---
name: weapp-migrate-api
description: Migrate WeChat MiniProgram wx.* API calls, platform permissions and business services to Expo or an existing React Native app. Use when resolving weapp-convertor API diagnostics or capability tasks, wiring host adapters or providers, or checking behavioural differences of wx APIs.
---

# Adapt platform capabilities

## Locate calls

Run `weapp-convertor inspect "$MINI" --format json --no-cache`. Use these fields to find call
sites:

- `manifest.apiCapabilities`;
- `report.permissions`;
- blocking `report.tasks`.

Then look for aliases, wrapper functions and dynamic access.

For each call, record what the caller actually depends on:

- return values;
- callback order;
- error codes;
- task objects.

## Implement

- Reuse host services first. Check installed versions, platform support and permission
  configuration.
- Expo packages the generator recommends still need checking in an existing RN host.
- Preserve the observable behaviour of `success`, `fail`, `complete` and Promises, including
  cancellation, progress and cleanup timing.
- Credentials, server sessions or payment flows that the host lacks are blockers. Never fake a
  successful result.
- Keep shared differences in one adapter layer.

## Verify

Cover the cases the code really hits:

- success, denial, cancellation and timeout;
- page teardown.

Verify the business call contract with test doubles and record device behaviour separately.

Deliver:

- the API-to-implementation mapping;
- dependency and permission changes;
- capabilities the host still has to provide.
