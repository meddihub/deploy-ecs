'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEcrImage, verifyImage } = require('./image');

const digest = `sha256:${'a'.repeat(64)}`;

test('parses ECR private tags, digests, default tags, and regional endpoints', () => {
  assert.deepEqual(
    parseEcrImage(
      '123456789012.dkr.ecr.eu-central-1.amazonaws.com/team/app:v1',
    ),
    {
      type: 'private',
      registryId: '123456789012',
      region: 'eu-central-1',
      repository: 'team/app',
      imageId: { imageTag: 'v1' },
    },
  );
  assert.deepEqual(
    parseEcrImage(`123456789012.dkr-ecr.us-west-2.on.aws/app:tag@${digest}`),
    {
      type: 'private',
      registryId: '123456789012',
      region: 'us-west-2',
      repository: 'app',
      imageId: { imageDigest: digest },
    },
  );
  assert.deepEqual(
    parseEcrImage('123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/app')
      .imageId,
    {
      imageTag: 'latest',
    },
  );
  assert.equal(parseEcrImage('docker.io/library/node:24'), null);
  assert.throws(
    () =>
      parseEcrImage(
        '123456789012.dkr.ecr.eu-central-1.amazonaws.com/app@sha256:bad',
      ),
    /Invalid ECR image/,
  );
  assert.throws(
    () => parseEcrImage('123.dkr.ecr.eu-central-1.amazonaws.com/app:v1'),
    /invalid ECR registry/,
  );
});

test('checks a private image by registry, repository and digest', async () => {
  let command;
  const image = `123456789012.dkr.ecr.eu-central-1.amazonaws.com/team/app@${digest}`;
  await verifyImage(image, {
    privateClient: {
      send: async (input) => {
        command = input;
        return { imageDetails: [{ imageStatus: 'ACTIVE' }] };
      },
    },
  });
  assert.equal(command.constructor.name, 'DescribeImagesCommand');
  assert.deepEqual(command.input, {
    registryId: '123456789012',
    repositoryName: 'team/app',
    imageIds: [{ imageDigest: digest }],
  });
});

test('private ECR errors, missing results, and archived images fail verification', async () => {
  const image = '123456789012.dkr.ecr.eu-central-1.amazonaws.com/app:missing';
  for (const response of [
    {},
    { imageDetails: [{ imageStatus: 'ARCHIVED' }] },
  ]) {
    await assert.rejects(
      verifyImage(image, { privateClient: { send: async () => response } }),
      /not found|not active/,
    );
  }
  await assert.rejects(
    verifyImage(image, {
      privateClient: {
        send: async () => {
          throw new Error('AccessDeniedException');
        },
      },
    }),
    /AccessDeniedException/,
  );
});

test('skips ECR Public and other non-private-ECR images', async () => {
  for (const image of [
    'public.ecr.aws/alias/repo:v1',
    'ecr-public.aws.com/alias/repo:v1',
    'docker.io/library/node:24',
  ]) {
    assert.equal(parseEcrImage(image), null);
    await verifyImage(image, {
      privateClient: {
        send: () => {
          throw new Error('unexpected ECR request');
        },
      },
    });
  }
});
