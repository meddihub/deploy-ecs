'use strict';

const { ECSClient } = require('@aws-sdk/client-ecs');
const { deployTarget, preflightTarget, validateTarget } = require('./deploy');

function parseServices(input) {
  const services = (input || '')
    .split(/[,\n]/)
    .map((service) => service.trim())
    .filter(Boolean);

  if (!services.length) {
    throw new Error('deployment requires at least one service');
  }

  if (new Set(services).size !== services.length) {
    throw new Error('services must not contain duplicates');
  }

  return services;
}

async function main() {
  const services = parseServices(process.env['INPUT_ECS-SERVICES']);
  const common = {
    cluster: process.env['INPUT_ECS-CLUSTER'],
    container: process.env['INPUT_TASKDEF-CONTAINER']?.trim(),
    imageTag: process.env['INPUT_TASKDEF-IMAGE-TAG']?.trim(),
  };

  for (const service of services) {
    validateTarget({ ...common, service });
  }

  const timeoutMs = parseTimeout(process.env['INPUT_DEPLOYMENT-TIMEOUT']);

  const region = process.env['INPUT_AWS-REGION']?.trim() || undefined;

  const client = new ECSClient({
    region,
    maxAttempts: 5,
    retryMode: 'standard',
  });

  try {
    // Pre-flight checks for each service
    const preflights = await Promise.allSettled(
      services.map((service) =>
        preflightTarget({ ...common, service }, client),
      ),
    );
    const preflightFailures = collectFailures(preflights, services);
    if (preflightFailures.length) {
      throw new Error(`Preflight failed:\n${preflightFailures.join('\n')}`);
    }

    // Deploy each service
    const results = await Promise.allSettled(
      preflights.map((result) => {
        if (result.status !== 'fulfilled')
          throw new Error('Unexpected preflight failure');
        return deployTarget(result.value, client, { timeoutMs });
      }),
    );

    const failures = collectFailures(results, services);

    if (failures.length) {
      throw new Error(`Deployment failed:\n${failures.join('\n')}`);
    }
  } finally {
    client.destroy();
  }
}

function parseTimeout(input) {
  const value = input?.trim() || '25';
  const minutes = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(minutes) ||
    minutes <= 0 ||
    !Number.isSafeInteger(minutes * 60_000)
  ) {
    throw new Error(
      'deployment-timeout must be a positive whole number of minutes',
    );
  }
  return minutes * 60_000;
}

function collectFailures(results, services) {
  return results.flatMap((result, index) => {
    if (result.status !== 'rejected') return [];
    const message = result.reason?.message || String(result.reason);
    return [
      message.startsWith(`${services[index]}:`)
        ? message
        : `${services[index]}: ${message}`,
    ];
  });
}

if (require.main === module) {
  main().catch((error) => {
    const message = String(error.message)
      .replaceAll('%', '%25')
      .replaceAll('\r', '%0D')
      .replaceAll('\n', '%0A');
    console.error(`::error::${message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseServices,
  parseTimeout,
};
