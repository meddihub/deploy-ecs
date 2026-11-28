'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateTarget,
  renderTaskDefinition,
  preflightTarget,
  deployTarget,
} = require('./deploy');

const target = {
  cluster: 'cluster',
  service: 'service',
  container: 'grpc-container',
  imageTag: 'release',
};

function mockClient(request) {
  return {
    send: (command) => request(command.constructor.name, command.input),
  };
}

async function prepareAndDeploy(target, client, options) {
  const prepared = await preflightTarget(target, client);
  return deployTarget(prepared, client, options);
}

test('rejects missing deployment inputs', () => {
  assert.throws(
    () => validateTarget({ ...target, imageTag: '' }),
    /requires imageTag/,
  );
  assert.throws(
    () => validateTarget({ ...target, imageTag: 'repo:latest' }),
    /valid Docker image tag/,
  );
  assert.throws(
    () => validateTarget({ ...target, imageTag: 'a'.repeat(129) }),
    /valid Docker image tag/,
  );
});

test('renders only the requested container and removes ECS response fields', () => {
  const original = {
    family: 'family',
    taskDefinitionArn: 'old-arn',
    revision: 1,
    enableFaultInjection: true,
    containerDefinitions: [
      { name: 'grpc-container', image: 'old' },
      { name: 'sidecar', image: 'sidecar' },
    ],
  };
  const rendered = renderTaskDefinition(original, target);
  assert.equal(rendered.containerDefinitions[0].image, 'old:release');
  assert.equal(rendered.containerDefinitions[1].image, 'sidecar');
  assert.equal(rendered.taskDefinitionArn, undefined);
  assert.equal(rendered.revision, undefined);
  assert.equal(rendered.enableFaultInjection, true);
  assert.equal(original.containerDefinitions[0].image, 'old');
  assert.throws(
    () => renderTaskDefinition(original, { ...target, container: 'missing' }),
    /expected one container/,
  );
});

test('defaults to the first container and rejects missing first containers', () => {
  const definition = {
    containerDefinitions: [
      { name: 'first', image: 'old' },
      { name: 'second', image: 'sidecar' },
    ],
  };
  for (const container of [undefined, '', '  ']) {
    const rendered = renderTaskDefinition(definition, { ...target, container });
    assert.equal(rendered.containerDefinitions[0].image, 'old:release');
    assert.equal(rendered.containerDefinitions[1].image, 'sidecar');
  }
  assert.throws(
    () =>
      renderTaskDefinition(
        { containerDefinitions: [] },
        { ...target, container: '' },
      ),
    /no named first container/,
  );
  assert.throws(
    () =>
      renderTaskDefinition(
        { containerDefinitions: [{}] },
        { ...target, container: '' },
      ),
    /no named first container/,
  );
});

test('registers the image and waits for the requested revision', async () => {
  const calls = [];
  let descriptions = 0;
  const request = async (operation, input) => {
    calls.push({ operation, input });
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          family: 'task',
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
        tags: [
          { key: 'team', value: 'example' },
          { key: 'aws:createdBy', value: 'AWS' },
        ],
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand')
      return { taskDefinition: { taskDefinitionArn: 'new-arn' } };
    if (operation === 'UpdateServiceCommand') return {};
    if (operation === 'DescribeServicesCommand') {
      if (descriptions++ === 0)
        return {
          services: [{ status: 'ACTIVE', taskDefinition: 'current-arn' }],
        };
      return {
        services: [
          {
            status: 'ACTIVE',
            desiredCount: 2,
            runningCount: 2,
            pendingCount: 0,
            deployments: [
              {
                status: 'PRIMARY',
                taskDefinition: 'new-arn',
                rolloutState: 'COMPLETED',
              },
            ],
          },
        ],
      };
    }
    throw new Error(`unexpected operation ${operation}`);
  };
  await prepareAndDeploy(target, mockClient(request));
  assert.deepEqual(
    calls.map((call) => call.operation),
    [
      'DescribeServicesCommand',
      'DescribeTaskDefinitionCommand',
      'RegisterTaskDefinitionCommand',
      'UpdateServiceCommand',
      'DescribeServicesCommand',
    ],
  );
  assert.equal(calls[1].input.taskDefinition, 'current-arn');
  assert.deepEqual(calls[1].input.include, ['TAGS']);
  assert.equal(calls[2].input.containerDefinitions[0].image, 'old:release');
  assert.deepEqual(calls[2].input.tags, [{ key: 'team', value: 'example' }]);
  assert.equal(calls[3].input.cluster, target.cluster);
  assert.equal(calls[3].input.service, target.service);
  assert.equal(calls[3].input.taskDefinition, 'new-arn');
});

test('fails when ECS rolls back to the old revision', async () => {
  let descriptions = 0;
  const request = async (operation) => {
    if (operation === 'DescribeServicesCommand' && descriptions++ === 0) {
      return { services: [{ status: 'ACTIVE', taskDefinition: 'old' }] };
    }
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand')
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    if (operation === 'UpdateServiceCommand') return {};
    return {
      services: [
        {
          status: 'ACTIVE',
          runningCount: 1,
          desiredCount: 1,
          deployments:
            descriptions === 2
              ? [
                  {
                    status: 'PRIMARY',
                    taskDefinition: 'new',
                    rolloutState: 'IN_PROGRESS',
                  },
                  { status: 'ACTIVE', taskDefinition: 'old' },
                ]
              : [
                  {
                    status: 'PRIMARY',
                    taskDefinition: 'old',
                    rolloutState: 'COMPLETED',
                  },
                ],
        },
      ],
    };
  };
  await assert.rejects(
    prepareAndDeploy(target, mockClient(request), { sleep: async () => {} }),
    /rolled back or was replaced/,
  );
});

test('detects a rollback that completes before the first polling request', async () => {
  const request = async (operation) => {
    if (operation === 'RegisterTaskDefinitionCommand') {
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    }
    if (operation === 'UpdateServiceCommand') {
      return { service: { deployments: [{ taskDefinition: 'new' }] } };
    }
    return {
      services: [
        {
          status: 'ACTIVE',
          runningCount: 1,
          desiredCount: 1,
          pendingCount: 0,
          deployments: [
            {
              status: 'PRIMARY',
              taskDefinition: 'old',
              rolloutState: 'COMPLETED',
            },
          ],
        },
      ],
    };
  };
  const prepared = { target, definition: {}, containerName: 'grpc-container' };
  await assert.rejects(
    deployTarget(prepared, mockClient(request)),
    /rolled back or was replaced/,
  );
});

test('logs circuit-breaker configuration and rollout state reasons', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  let descriptions = 0;
  const request = async (operation) => {
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand') {
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    }
    if (operation === 'UpdateServiceCommand') return {};
    if (descriptions++ === 0) {
      return {
        services: [
          {
            status: 'ACTIVE',
            taskDefinition: 'old',
            deploymentConfiguration: {
              deploymentCircuitBreaker: { enable: true, rollback: true },
            },
          },
        ],
      };
    }
    return {
      services: [
        {
          status: 'ACTIVE',
          deployments: [
            {
              status: 'PRIMARY',
              taskDefinition: 'new',
              rolloutState: 'FAILED',
              rolloutStateReason: 'circuit breaker triggered',
            },
          ],
        },
      ],
    };
  };
  await assert.rejects(
    prepareAndDeploy(target, mockClient(request)),
    /circuit breaker triggered/,
  );
  const messages = log.mock.calls.map((call) => call.arguments[0]);
  assert.ok(
    messages.some((message) =>
      message.includes(
        'Circuit breaker configuration: enabled=true rollback=true',
      ),
    ),
  );
  assert.ok(
    messages.some(
      (message) =>
        message.includes('Rollout status: state=FAILED') &&
        message.includes('reason="circuit breaker triggered"'),
    ),
  );
});

test('fails when the rollout reports an error', async () => {
  let descriptions = 0;
  const request = async (operation) => {
    if (operation === 'DescribeServicesCommand' && descriptions++ === 0) {
      return { services: [{ status: 'ACTIVE', taskDefinition: 'old' }] };
    }
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand')
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    if (operation === 'UpdateServiceCommand') return {};
    return {
      services: [
        {
          status: 'ACTIVE',
          deployments: [
            {
              status: 'PRIMARY',
              taskDefinition: 'new',
              rolloutState: 'FAILED',
              rolloutStateReason: 'unhealthy',
            },
          ],
        },
      ],
    };
  };
  await assert.rejects(
    prepareAndDeploy(target, mockClient(request)),
    /unhealthy/,
  );
});

test('times out rather than accepting a stable old revision', async () => {
  let time = 0;
  let descriptions = 0;
  const request = async (operation) => {
    if (operation === 'DescribeServicesCommand' && descriptions++ === 0) {
      return { services: [{ status: 'ACTIVE', taskDefinition: 'old' }] };
    }
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand')
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    if (operation === 'UpdateServiceCommand') return {};
    return {
      services: [
        {
          status: 'ACTIVE',
          runningCount: 1,
          desiredCount: 1,
          deployments: [
            {
              status: 'PRIMARY',
              taskDefinition: 'old',
              rolloutState: 'COMPLETED',
            },
          ],
        },
      ],
    };
  };
  await assert.rejects(
    prepareAndDeploy(target, mockClient(request), {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      timeoutMs: 30_000,
    }),
    /timed out/,
  );
});

test('waits for pending tasks even if the new revision is the only deployment', async () => {
  let descriptions = 0;
  let sleeps = 0;
  const request = async (operation) => {
    if (operation === 'DescribeTaskDefinitionCommand') {
      return {
        taskDefinition: {
          containerDefinitions: [{ name: 'grpc-container', image: 'old' }],
        },
      };
    }
    if (operation === 'RegisterTaskDefinitionCommand')
      return { taskDefinition: { taskDefinitionArn: 'new' } };
    if (operation === 'UpdateServiceCommand') return {};
    if (descriptions++ === 0)
      return { services: [{ status: 'ACTIVE', taskDefinition: 'old' }] };
    return {
      services: [
        {
          status: 'ACTIVE',
          runningCount: 1,
          desiredCount: 1,
          pendingCount: descriptions === 2 ? 1 : 0,
          deployments: [
            {
              status: 'PRIMARY',
              taskDefinition: 'new',
              rolloutState: 'COMPLETED',
            },
          ],
        },
      ],
    };
  };
  await prepareAndDeploy(target, mockClient(request), {
    sleep: async () => {
      sleeps++;
    },
  });
  assert.equal(sleeps, 1);
});

test('rejects missing services and unsupported deployment controllers before registering', async () => {
  for (const response of [
    { failures: [{ reason: 'MISSING' }] },
    {
      services: [
        {
          status: 'ACTIVE',
          taskDefinition: 'old',
          deploymentController: { type: 'CODE_DEPLOY' },
        },
      ],
    },
  ]) {
    const calls = [];
    await assert.rejects(
      preflightTarget(
        target,
        mockClient(async (operation) => {
          calls.push(operation);
          return response;
        }),
      ),
      /MISSING|only the ECS deployment controller/,
    );
    assert.deepEqual(calls, ['DescribeServicesCommand']);
  }
});

test('replaces tags and digests while preserving repository and registry port', () => {
  for (const [image, expected] of [
    ['registry:5000/team/app:old', 'registry:5000/team/app:release'],
    ['registry:5000/team/app', 'registry:5000/team/app:release'],
    ['registry:5000/team/app@sha256:abcdef', 'registry:5000/team/app:release'],
    [
      'registry:5000/team/app:old@sha256:abcdef',
      'registry:5000/team/app:release',
    ],
    ['ubuntu', 'ubuntu:release'],
  ]) {
    const definition = {
      containerDefinitions: [{ name: 'grpc-container', image }],
    };
    assert.equal(
      renderTaskDefinition(definition, target).containerDefinitions[0].image,
      expected,
    );
  }
  for (const image of [
    undefined,
    '',
    '  ',
    'repo:',
    'repo@',
    'repo@sha:a@sha:b',
    'https://registry/repo',
  ]) {
    assert.throws(
      () =>
        renderTaskDefinition(
          { containerDefinitions: [{ name: 'grpc-container', image }] },
          target,
        ),
      /no valid image|invalid image/,
    );
  }
});
