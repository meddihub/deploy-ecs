# Deploy ECS services

Deploy an image tag to multiple Amazon ECS services in a single cluster and
region. The action reads each service's current task definition and replaces the
selected container's image tag while retaining its repository. It registers a new
revision, updates the service, and waits for that revision to become stable.
Other containers and task definition settings are retained. Task definition
tags are not copied or added during deployment.

Services and containers are preflighted concurrently. If any preflight fails, no
task definitions are registered and no services are updated. After all checks
pass, services deploy concurrently. The action waits for all of them to finish
and fails if any fails or does not stabilize within the configured timeout
(25 minutes by default, per service after its update). A deployment failure does
**not** undo deployments already started for other services. An ECS rollback,
failed rollout, missing or inactive service, or missing container also fails the
action. Log messages are prefixed with the service name.
The action reports each service's existing circuit-breaker and rollback
configuration, plus ECS rollout state and reason updates. It does not change
those settings; ECS controls whether a failed deployment is rolled back.

Before updating any services, the action checks that a private ECR image exists.
Private ECR references are checked in the registry's region, including cross-account
registries, and must be active. Private ECR supports both
`<account>.dkr.ecr.<region>.amazonaws.com` and dual-stack
`<account>.dkr-ecr.<region>.on.aws` registry URLs. A missing or inactive image,
insufficient permissions, or a failed check fails the action before deployment.
Images in ECR Public and other registries are not checked. The tag is applied to
each service's own image repository, which may be different for each service.
Any existing tag or digest is replaced. Use immutable tags: the action does not
pin the image by digest, and a tag can change after the check. Concurrent external
service changes can also invalidate the preflight.

## Usage

Configure AWS credentials before this action. The ECS region comes from
`aws-region` when supplied, or from the AWS SDK's standard region configuration
otherwise. Credentials use the AWS SDK's standard provider chain. The example
uses GitHub OIDC:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::123456789012:role/github-deploy
          aws-region: eu-central-1

      # Replace OWNER/REPOSITORY and the version with your published action.
      - uses: OWNER/REPOSITORY@v1
        with:
          ecs-cluster: my-cluster
          ecs-services: |
            api
            worker
          taskdef-container: app
          taskdef-image-tag: release-123
          deployment-timeout: '30'
```

`ecs-services` may also be comma-separated. When `taskdef-container` is omitted
or blank, the first container in each service's task definition is updated;
otherwise every service must have a container with the supplied name. The action
supports services using the ECS deployment controller, not CodeDeploy or external
controllers. The existing ECS service deployment settings, including rollback
and circuit-breaker configuration, remain in effect.

| Input                | Required | Description                                                              |
| -------------------- | -------- | ------------------------------------------------------------------------ |
| `aws-region`         | No       | ECS region; defaults to the AWS SDK region configuration                 |
| `ecs-cluster`        | Yes      | ECS cluster name or ARN                                                  |
| `ecs-services`       | Yes      | Service names, separated by commas or newlines; duplicates are rejected  |
| `taskdef-container`  | No       | Container name in each task definition; defaults to the first container  |
| `taskdef-image-tag`  | Yes      | Docker image tag to set on each selected container                       |
| `deployment-timeout` | No       | Positive whole minutes to wait for each service after update; default 25 |

The AWS identity needs `ecs:DescribeServices`, `ecs:DescribeTaskDefinition`,
`ecs:RegisterTaskDefinition`, and `ecs:UpdateService`. It also needs
`iam:PassRole` for the task and execution roles used by the task definitions.
Scope permissions to the appropriate resources where AWS supports it.

For a private ECR image, the identity also needs `ecr:DescribeImages` on the
repository and access to the registry in the image URI.
The image check does not verify that ECS task execution roles can pull the image.

## Development

Node.js 24 and npm are required.

```sh
npm ci
npm run format:check
npm run lint
npm run build
npm test
```

Use `npm run format` to format project files.

Run `npm ci` before rebuilding to use the exact dependency versions in
`package-lock.json`; other installed versions can produce a different bundle.

Commit the generated `dist/` files alongside source changes: GitHub executes the
bundled action without installing dependencies. Tests include a local mock ECS
endpoint and do not require AWS credentials. CI verifies the bundle is current.

## License

MIT. Bundled dependency notices are in [dist/LICENSES.txt](dist/LICENSES.txt).
