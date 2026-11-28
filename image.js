'use strict';

const { ECRClient, DescribeImagesCommand } = require('@aws-sdk/client-ecr');

function parseEcrImage(image) {
  const slash = image.indexOf('/');
  const host = slash < 0 ? image : image.slice(0, slash);
  const privateRegistry = host.match(
    /^(\d{12})\.(?:dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?|dkr-ecr\.([a-z0-9-]+)\.on\.aws)$/,
  );
  if (!privateRegistry) {
    if (/\.dkr[.-]ecr[.-]/i.test(host)) {
      throw new Error(`Unsupported or invalid ECR registry: ${host}`);
    }
    return null;
  }

  const path = slash < 0 ? '' : image.slice(slash + 1);
  const match = path.match(
    /^([a-z0-9]+(?:(?:[._-]+[a-z0-9]+)|(?:\/[a-z0-9]+))*)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/,
  );
  if (!match) {
    throw new Error(`Invalid ECR image reference: ${image}`);
  }
  const reference = match[3] || match[2] || 'latest';
  return {
    type: 'private',
    registryId: privateRegistry[1],
    region: privateRegistry[2] || privateRegistry[3],
    repository: match[1],
    imageId: match[3] ? { imageDigest: match[3] } : { imageTag: reference },
  };
}

async function verifyImage(image, options = {}) {
  const log = options.log || console.log;
  const parsed = parseEcrImage(image);
  if (!parsed) {
    log('Image is not in private ECR; skipping image existence check');
    return;
  }
  log(`Checking ECR image: ${image}`);
  const client =
    options.privateClient ||
    new ECRClient({
      region: parsed.region,
      maxAttempts: 5,
      retryMode: 'standard',
    });
  try {
    const result = await client.send(
      new DescribeImagesCommand({
        registryId: parsed.registryId,
        repositoryName: parsed.repository,
        imageIds: [parsed.imageId],
      }),
    );

    if (!result.imageDetails?.length) {
      throw new Error(`ECR image not found: ${image}`);
    }

    if (
      result.imageDetails[0].imageStatus &&
      result.imageDetails[0].imageStatus !== 'ACTIVE'
    ) {
      throw new Error(
        `ECR image is not active: ${image} (${result.imageDetails[0].imageStatus})`,
      );
    }
  } finally {
    if (!options.privateClient) {
      client.destroy();
    }
  }
  log(`ECR image found: ${image}`);
}

module.exports = {
  parseEcrImage,
  verifyImage,
};
