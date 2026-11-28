'use strict';

const {
  DescribeTaskDefinitionCommand,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
  DescribeServicesCommand,
} = require('@aws-sdk/client-ecs');
const { verifyImage } = require('./image');

const READ_ONLY_FIELDS = [
  'compatibilities',
  'registeredAt',
  'registeredBy',
  'requiresAttributes',
  'revision',
  'status',
  'taskDefinitionArn',
];

const REQUIRED_FIELDS = ['cluster', 'imageTag', 'service'];

function validateTarget(target) {
  for (const field of REQUIRED_FIELDS) {
    if (typeof target[field] !== 'string' || !target[field].trim()) {
      throw new Error(`deployment requires ${field}`);
    }
  }

  if (target.container != null && typeof target.container !== 'string') {
    throw new Error('deployment container must be a string');
  }
  if (!/^[\w][\w.-]{0,127}$/.test(target.imageTag)) {
    throw new Error('deployment imageTag must be a valid Docker image tag');
  }

  return target;
}

function renderTaskDefinition(taskDefinition, target) {
  if (!taskDefinition || !Array.isArray(taskDefinition.containerDefinitions)) {
    throw new Error(
      `${target.service}: task definition has no container definitions`,
    );
  }

  const definition = structuredClone(taskDefinition);
  const name = target.container?.trim();
  const containers = name
    ? definition.containerDefinitions.filter(
        (container) => container.name === name,
      )
    : definition.containerDefinitions.slice(0, 1);

  if (!name && (!containers[0] || !containers[0].name)) {
    throw new Error(
      `${target.service}: task definition has no named first container`,
    );
  }

  if (name && containers.length !== 1) {
    throw new Error(`${target.service}: expected one container named ${name}`);
  }

  const currentImage = containers[0].image;
  if (
    typeof currentImage !== 'string' ||
    !currentImage ||
    /\s|:\/\//.test(currentImage)
  ) {
    throw new Error(`${target.service}: selected container has no valid image`);
  }
  const parts = currentImage.split('@');
  if (parts.length > 2 || (parts.length === 2 && !parts[1])) {
    throw new Error(
      `${target.service}: selected container has an invalid image`,
    );
  }
  const original = parts[0];
  const lastColon = original.lastIndexOf(':');
  const lastSlash = original.lastIndexOf('/');
  const repository =
    lastColon > lastSlash ? original.slice(0, lastColon) : original;
  if (
    !repository ||
    repository.startsWith('/') ||
    repository.endsWith('/') ||
    (lastColon > lastSlash && lastColon === original.length - 1)
  ) {
    throw new Error(
      `${target.service}: selected container has an invalid image`,
    );
  }
  containers[0].image = `${repository}:${target.imageTag}`;

  for (const field of READ_ONLY_FIELDS) {
    delete definition[field];
  }

  return definition;
}

async function preflightTarget(target, client) {
  validateTarget(target);
  const log = (message) => console.log(`[${target.service}] ${message}`);
  log(
    `Starting preflight: cluster=${target.cluster} service=${target.service} container=${target.container || '(first)'}`,
  );

  const serviceResult = await client.send(
    new DescribeServicesCommand({
      cluster: target.cluster,
      services: [target.service],
    }),
  );
  if (serviceResult.failures?.length) {
    throw new Error(
      `${target.service}: ${serviceResult.failures.map((failure) => failure.reason || 'service lookup failed').join(', ')}`,
    );
  }
  const service = serviceResult.services?.[0];
  if (!service || service.status !== 'ACTIVE' || !service.taskDefinition) {
    throw new Error(
      `${target.service}: service is missing, inactive, or has no task definition`,
    );
  }
  if (
    service.deploymentController &&
    service.deploymentController.type !== 'ECS'
  ) {
    throw new Error(
      `${target.service}: only the ECS deployment controller is supported`,
    );
  }
  const circuitBreaker =
    service.deploymentConfiguration?.deploymentCircuitBreaker;
  log(
    `Circuit breaker configuration: enabled=${circuitBreaker?.enable ?? 'unknown'} rollback=${circuitBreaker?.rollback ?? 'unknown'}`,
  );

  log(`Fetching task definition: ${service.taskDefinition}`);
  const described = await client.send(
    new DescribeTaskDefinitionCommand({
      taskDefinition: service.taskDefinition,
      include: ['TAGS'],
    }),
  );

  const definition = renderTaskDefinition(described.taskDefinition, target);
  if (described.tags) {
    definition.tags = described.tags.filter(
      (tag) => !tag.key?.toLowerCase().startsWith('aws:'),
    );
  }

  const containerName =
    target.container?.trim() || definition.containerDefinitions[0].name;
  const image = definition.containerDefinitions.find(
    (container) => container.name === containerName,
  ).image;
  log(`Image: ${image}`);
  await verifyImage(image, { log });
  return { target, definition, containerName };
}

async function deployTarget(prepared, client, options = {}) {
  const { target, definition, containerName } = prepared;
  const sleep =
    options.sleep ||
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || Date.now;
  const timeoutMs = options.timeoutMs ?? 25 * 60_000;
  const log = (message) => console.log(`[${target.service}] ${message}`);
  log(
    `Starting deployment: cluster=${target.cluster} service=${target.service} container=${containerName}`,
  );
  log(`Registering task definition with updated container: ${containerName}`);
  const registered = await client.send(
    new RegisterTaskDefinitionCommand(definition),
  );

  const taskArn = registered.taskDefinition?.taskDefinitionArn;
  if (!taskArn) {
    throw new Error(
      `${target.service}: ECS returned no registered task definition ARN`,
    );
  }

  log(`Registered task definition: ${taskArn}`);

  log(`Updating ECS service: ${target.cluster}/${target.service}`);
  const updated = await client.send(
    new UpdateServiceCommand({
      cluster: target.cluster,
      service: target.service,
      taskDefinition: taskArn,
    }),
  );
  log(
    `Waiting for rollout stability (timeout ${Math.round(timeoutMs / 1000)}s): ${target.cluster}/${target.service}`,
  );

  const deadline = now() + timeoutMs;
  let observed =
    updated.service?.deployments?.some(
      (deployment) => deployment.taskDefinition === taskArn,
    ) ?? false;
  while (now() < deadline) {
    const result = await client.send(
      new DescribeServicesCommand({
        cluster: target.cluster,
        services: [target.service],
      }),
    );
    if (result.failures?.length) {
      throw new Error(
        `${target.service}: ${result.failures.map((failure) => failure.reason || 'service lookup failed').join(', ')}`,
      );
    }
    const service = result.services?.[0];
    if (!service || service.status !== 'ACTIVE') {
      throw new Error(`${target.service}: service is missing or not active`);
    }

    const deployments = service.deployments || [];
    const deployment = deployments.find(
      (item) => item.taskDefinition === taskArn,
    );
    if (deployment) {
      observed = true;
    }

    log(
      `Rollout status: state=${deployment?.rolloutState ?? 'unknown'} ` +
        `running=${service.runningCount ?? 'unknown'} desired=${service.desiredCount ?? 'unknown'} ` +
        `pending=${service.pendingCount ?? 'unknown'} deployments=${deployments.length}` +
        (deployment?.rolloutStateReason
          ? ` reason=${JSON.stringify(deployment.rolloutStateReason)}`
          : ''),
    );

    if (deployment?.rolloutState === 'FAILED') {
      throw new Error(
        `${target.service}: ${deployment.rolloutStateReason || 'deployment failed'}`,
      );
    }

    const primary = deployments.find((item) => item.status === 'PRIMARY');
    if (
      observed &&
      !deployment &&
      primary?.taskDefinition !== taskArn &&
      deployments.length === 1
    ) {
      throw new Error(
        `${target.service}: deployment rolled back or was replaced`,
      );
    }

    if (
      primary?.taskDefinition === taskArn &&
      deployments.length === 1 &&
      Number.isInteger(service.runningCount) &&
      Number.isInteger(service.desiredCount) &&
      service.runningCount === service.desiredCount &&
      service.pendingCount === 0 &&
      (!primary.rolloutState || primary.rolloutState === 'COMPLETED')
    ) {
      log(`Deployment stable: ${target.cluster}/${target.service}`);
      return;
    }

    await sleep(Math.min(15_000, Math.max(0, deadline - now())));
  }

  throw new Error(
    `${target.service}: timed out waiting for deployment stability`,
  );
}

module.exports = {
  validateTarget,
  renderTaskDefinition,
  preflightTarget,
  deployTarget,
};
