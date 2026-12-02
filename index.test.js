'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { parseServices, parseTimeout } = require('./index');

test('parses service lists and rejects empty or duplicate names', () => {
  assert.deepEqual(parseServices(' one, two\nthree\r\n'), [
    'one',
    'two',
    'three',
  ]);
  assert.throws(() => parseServices(' , \n '), /at least one service/);
  assert.throws(() => parseServices('one, one'), /duplicates/);
});

test('validates deployment timeout in whole minutes', () => {
  assert.equal(parseTimeout(undefined), 25 * 60_000);
  assert.equal(parseTimeout(' 2 '), 120_000);
  for (const value of [
    '0',
    '-1',
    '1.5',
    'Infinity',
    '1e3',
    '999999999999999999999',
  ]) {
    assert.throws(() => parseTimeout(value), /positive whole number/);
  }
});

async function runAction({
  failOne = false,
  failUpdate = false,
  missingContainer = false,
  ecrMissing = false,
  images = { one: 'registry/app-one:old', two: 'registry/app-two@sha256:old' },
  tag = 'release',
  container = 'app',
  region = '',
  timeout = '',
  environmentRegion = 'eu-central-1',
} = {}) {
  const calls = [];
  const taskArns = new Map();
  const serviceWaiting = [];
  const taskWaiting = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const operation = req.headers['x-amz-target']?.split('.').pop();
    const input = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ operation, input, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/x-amz-json-1.1');
    let response = {};
    if (operation === 'DescribeImages') {
      if (ecrMissing && input.repositoryName.endsWith('two')) {
        res.statusCode = 400;
        response = {
          __type: 'ImageNotFoundException',
          message: 'Image not found',
        };
      } else {
        response = { imageDetails: [{ imageStatus: 'ACTIVE' }] };
      }
    } else if (operation === 'DescribeServices') {
      const name = input.services[0];
      if (!taskArns.has(name)) {
        await new Promise((resolve) => {
          serviceWaiting.push(resolve);
          if (serviceWaiting.length === 2)
            serviceWaiting.forEach((done) => done());
        });
        response =
          failOne && name === 'one'
            ? { failures: [{ reason: 'MISSING' }] }
            : {
                services: [
                  {
                    status: 'ACTIVE',
                    taskDefinition: `old-${name}`,
                    deploymentConfiguration: {
                      deploymentCircuitBreaker: {
                        enable: true,
                        rollback: true,
                      },
                    },
                  },
                ],
              };
      } else {
        response = {
          services: [
            {
              status: 'ACTIVE',
              desiredCount: 1,
              runningCount: 1,
              pendingCount: 0,
              deployments: [
                {
                  status: 'PRIMARY',
                  taskDefinition: taskArns.get(name),
                  rolloutState: 'COMPLETED',
                  rolloutStateReason: 'deployment completed',
                },
              ],
            },
          ],
        };
      }
    } else if (operation === 'DescribeTaskDefinition') {
      if (!failOne) {
        await new Promise((resolve) => {
          taskWaiting.push(resolve);
          if (taskWaiting.length === 2) taskWaiting.forEach((done) => done());
        });
      }
      const name = input.taskDefinition.slice(4);
      response = {
        taskDefinition: {
          family: input.taskDefinition,
          containerDefinitions: [
            { name: `first-${name}`, image: `registry/first-${name}:old` },
            {
              name: missingContainer && name === 'one' ? 'missing' : 'app',
              image: images[name],
            },
          ],
        },
      };
    } else if (operation === 'RegisterTaskDefinition') {
      response = {
        taskDefinition: { taskDefinitionArn: `new-${input.family}` },
      };
    } else if (operation === 'UpdateService') {
      if (failUpdate && input.service === 'one') {
        res.statusCode = 400;
        response = {
          __type: 'InvalidParameterException',
          message: 'update failed',
        };
      } else {
        taskArns.set(input.service, input.taskDefinition);
      }
    }
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const env = {
      ...process.env,
      'INPUT_ECS-CLUSTER': 'cluster',
      'INPUT_ECS-SERVICES': 'one\ntwo',
      'INPUT_TASKDEF-CONTAINER': container,
      'INPUT_TASKDEF-IMAGE-TAG': tag,
      'INPUT_DEPLOYMENT-TIMEOUT': timeout,
      'INPUT_AWS-REGION': region,
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
      AWS_SESSION_TOKEN: 'test-session-token',
      AWS_REGION: environmentRegion,
      AWS_ENDPOINT_URL: `http://127.0.0.1:${server.address().port}`,
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    };
    delete env.AWS_PROFILE;
    const child = spawn(
      process.execPath,
      [path.join(__dirname, 'dist/index.js')],
      { env },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const exitCode = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    return { calls, stdout, stderr, exitCode };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test(
  'preflights in parallel then deploys each service with its own image repository',
  { timeout: 10_000 },
  async () => {
    const { calls, stdout, stderr, exitCode } = await runAction();
    assert.equal(exitCode, 0, stderr);
    assert.deepEqual(
      calls.slice(0, 2).map((call) => call.operation),
      ['DescribeServices', 'DescribeServices'],
    );
    const descriptions = calls.filter(
      (call) => call.operation === 'DescribeTaskDefinition',
    );
    assert.ok(descriptions.every((call) => !('include' in call.input)));
    assert.deepEqual(
      descriptions.map((call) => call.input.taskDefinition).sort(),
      ['old-one', 'old-two'],
    );
    assert.ok(
      calls.findIndex((call) => call.operation === 'RegisterTaskDefinition') >
        calls.findLastIndex(
          (call) => call.operation === 'DescribeTaskDefinition',
        ),
    );
    const registrations = calls.filter(
      (call) => call.operation === 'RegisterTaskDefinition',
    );
    assert.ok(registrations.every((call) => !('tags' in call.input)));
    assert.deepEqual(
      registrations
        .map((call) => [
          call.input.family,
          call.input.containerDefinitions[1].image,
        ])
        .sort(),
      [
        ['old-one', 'registry/app-one:release'],
        ['old-two', 'registry/app-two:release'],
      ],
    );
    assert.deepEqual(
      calls
        .filter((call) => call.operation === 'UpdateService')
        .map((call) => [call.input.service, call.input.taskDefinition])
        .sort(),
      [
        ['one', 'new-old-one'],
        ['two', 'new-old-two'],
      ],
    );
    for (const call of calls)
      assert.match(call.authorization, /test-access-key/);
    for (const service of ['one', 'two']) {
      for (const label of [
        'Starting preflight:',
        'Circuit breaker configuration:',
        'Image:',
        'Starting deployment:',
        'Rollout status:',
        'Deployment stable:',
      ]) {
        assert.ok(
          stdout
            .split('\n')
            .some((line) => line.startsWith(`[${service}] ${label}`)),
        );
      }
      assert.match(
        stdout,
        new RegExp(
          `\\[${service}\\] Circuit breaker configuration: enabled=true rollback=true`,
        ),
      );
      assert.match(
        stdout,
        new RegExp(
          `\\[${service}\\] Rollout status: state=COMPLETED.*reason="deployment completed"`,
        ),
      );
    }
    for (const line of stdout.trim().split('\n'))
      assert.match(line, /^\[(one|two)\] /);
    assert.doesNotMatch(
      stdout,
      /test-access-key|test-secret-key|test-session-token/,
    );
  },
);

test(
  'defaults to the first container in each task definition',
  { timeout: 10_000 },
  async () => {
    const { calls, stderr, exitCode } = await runAction({ container: ' ' });
    assert.equal(exitCode, 0, stderr);
    const registrations = calls.filter(
      (call) => call.operation === 'RegisterTaskDefinition',
    );
    assert.deepEqual(
      registrations
        .map((call) => call.input.containerDefinitions[0].image)
        .sort(),
      ['registry/first-one:release', 'registry/first-two:release'],
    );
  },
);

test(
  'uses ECS region override and configurable deployment timeout',
  { timeout: 10_000 },
  async () => {
    for (const [region, expected] of [
      ['us-west-2', 'us-west-2'],
      ['', 'eu-central-1'],
    ]) {
      const { calls, stdout, stderr, exitCode } = await runAction({
        region,
        timeout: '2',
      });
      assert.equal(exitCode, 0, stderr);
      assert.match(stdout, /timeout 120s/);
      for (const call of calls)
        assert.match(
          call.authorization,
          new RegExp(`/${expected}/ecs/aws4_request`),
        );
    }
  },
);

test(
  'rejects invalid tag and timeout before contacting AWS',
  { timeout: 10_000 },
  async () => {
    for (const [options, error] of [
      [{ tag: 'app:latest' }, /valid Docker image tag/],
      [{ timeout: '0' }, /positive whole number/],
    ]) {
      const { calls, stderr, exitCode } = await runAction(options);
      assert.equal(exitCode, 1);
      assert.match(stderr, error);
      assert.deepEqual(calls, []);
    }
  },
);

test(
  'any missing service or container prevents all registrations and updates',
  { timeout: 10_000 },
  async () => {
    for (const [options, error] of [
      [{ failOne: true }, /MISSING/],
      [{ missingContainer: true }, /expected one container/],
    ]) {
      const { calls, stderr, exitCode } = await runAction(options);
      assert.equal(exitCode, 1);
      assert.match(stderr, error);
      assert.equal(
        calls.filter(
          (call) =>
            call.operation === 'RegisterTaskDefinition' ||
            call.operation === 'UpdateService',
        ).length,
        0,
      );
    }
  },
);

test(
  'deployment errors are reported after other deployments finish',
  { timeout: 10_000 },
  async () => {
    const { calls, stdout, stderr, exitCode } = await runAction({
      failUpdate: true,
    });
    assert.equal(exitCode, 1);
    assert.match(stderr, /one:.*update failed/);
    assert.match(stdout, /Deployment stable: cluster\/two/);
    assert.equal(
      calls.filter((call) => call.operation === 'UpdateService').length,
      2,
    );
  },
);

test(
  'checks each private ECR repository before deploying, for both endpoint formats',
  { timeout: 10_000 },
  async () => {
    for (const host of [
      '123456789012.dkr.ecr.eu-central-1.amazonaws.com',
      '123456789012.dkr-ecr.eu-central-1.on.aws',
    ]) {
      const images = {
        one: `${host}/team/app-one:old`,
        two: `${host}/team/app-two@sha256:old`,
      };
      const { calls, stderr, exitCode } = await runAction({ images });
      assert.equal(exitCode, 0, stderr);
      const checks = calls.filter(
        (call) => call.operation === 'DescribeImages',
      );
      assert.deepEqual(checks.map((call) => call.input.repositoryName).sort(), [
        'team/app-one',
        'team/app-two',
      ]);
      for (const call of checks) {
        assert.deepEqual(call.input.imageIds, [{ imageTag: 'release' }]);
        assert.match(call.authorization, /\/eu-central-1\/ecr\/aws4_request/);
      }
      assert.ok(
        calls.findIndex((call) => call.operation === 'RegisterTaskDefinition') >
          calls.findLastIndex((call) => call.operation === 'DescribeImages'),
      );
    }
  },
);

test(
  'missing private ECR image prevents all deployments',
  { timeout: 10_000 },
  async () => {
    const host = '123456789012.dkr-ecr.eu-central-1.on.aws';
    const { calls, stderr, exitCode } = await runAction({
      images: { one: `${host}/app-one:old`, two: `${host}/app-two:old` },
      ecrMissing: true,
    });
    assert.equal(exitCode, 1);
    assert.match(stderr, /Image not found/);
    assert.equal(
      calls.filter(
        (call) =>
          call.operation === 'RegisterTaskDefinition' ||
          call.operation === 'UpdateService',
      ).length,
      0,
    );
  },
);

test(
  'deploys ECR Public images without an existence check',
  { timeout: 10_000 },
  async () => {
    const { calls, stdout, stderr, exitCode } = await runAction({
      images: {
        one: 'public.ecr.aws/alias/one:old',
        two: 'ecr-public.aws.com/alias/two:old',
      },
    });
    assert.equal(exitCode, 0, stderr);
    assert.match(stdout, /skipping image existence check/);
    assert.equal(
      calls.filter((call) => call.operation === 'DescribeImages').length,
      0,
    );
    assert.deepEqual(
      calls
        .filter((call) => call.operation === 'RegisterTaskDefinition')
        .map((call) => call.input.containerDefinitions[1].image)
        .sort(),
      [
        'ecr-public.aws.com/alias/two:release',
        'public.ecr.aws/alias/one:release',
      ],
    );
  },
);
