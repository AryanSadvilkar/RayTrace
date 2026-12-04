# @raytrace-cli/sdk

Create and drive [RayTrace](https://raytracer.si) cloud sandboxes from code. Every coding-agent session in a sandbox is recorded to your organization's dashboard.

```sh
npm install @raytrace-cli/sdk
```

Node.js 20 or newer. No dependencies.

## Authenticate

Create an org API key on your RayTrace account page (**Account → API keys**) and set it in the environment:

```sh
export RAYTRACE_API_KEY=rtk_...
```

Or pass it directly: `new RayTrace({ apiKey: 'rtk_...' })`.

## Quickstart

```js
import RayTrace from '@raytrace-cli/sdk';

const rt = new RayTrace();

// Upload a project folder (.git, .env, keys and credentials are left out).
const sandbox = await rt.sandboxes.create({ name: 'my-app', dir: '.', size: 'small' });

const result = await sandbox.exec('npm test', { timeoutSeconds: 300 });
console.log(result.exitCode, result.stdout);

await sandbox.stop();
```

## Sandboxes

| Call | What it does |
| --- | --- |
| `rt.sandboxes.create({ name, size, dir \| files \| archive })` | New sandbox from a folder, an in-memory file map, or a `.tar.gz` |
| `rt.sandboxes.create({ repo, ref })` | New sandbox from a Git repository: an https or ssh URL, or `owner/name` on GitHub; `ref` picks a branch or tag. Cloned with this machine's `git` and credentials |
| `rt.sandboxes.list()` / `rt.sandboxes.get(id)` | Your organization's sandboxes |
| `sandbox.exec(command, { timeoutSeconds })` | Runs a command and waits for `{ exitCode, stdout, stderr, state }` |
| `sandbox.stop()` | Stops it; files are kept and billing stops |
| `sandbox.start({ size })` | Starts it again, restoring an archived sandbox first |
| `sandbox.keepAlive(minutes)` | Holds off the idle stop for a long-running job (up to 4 hours) |
| `sandbox.destroy({ keepTraces })` | Deletes it; `keepTraces: true` keeps its recordings on paid plans |
| `sandbox.status`, `sandbox.size` | From the last fetch |

Sizes are `small`, `medium` and `large`.

## Connect GitHub

A sandbox can clone, fetch and push a GitHub repository without any GitHub
key inside it: its git goes through RayTrace, which opens the repositories
attached to it with your organization's RayTrace GitHub App. First, an org
admin installs the App on the repositories and connects it on the
[account page](https://raytracer.si/account.html).

```js
const sandbox = await rt.sandboxes.create({ repo: 'acme/app', connect: true });
sandbox.git;   // { repo: 'acme/app', branch: 'raytrace/1a2b3c4d/work', ... }
await sandbox.exec('git commit -am "Fix" && git push -u origin HEAD');
```

| Call | What it does |
| --- | --- |
| `rt.sandboxes.create({ repo, connect: true })` | Uploads, then attaches `repo` and makes `/workspace` a clone of it on its work branch. With `dir` or `files`, those are uploaded and `repo` is what it is connected to |
| `sandbox.connectRepo(repo, { ref, commit })` | The same for a sandbox that exists |
| `sandbox.repos.list()` / `sandbox.repos.set([...])` | The repositories its git may open; `set` replaces the list, `[]` takes them all off |

An agent in the sandbox pushes only to branches under `raytrace/<8 characters
of the sandbox id>/`; anything else, including `main`, is refused, and no branch
can be deleted. Every clone, fetch and push is recorded with the sandbox's evidence.

## RayTrace models

A sandbox's agents run on your own Claude / Codex sign-in unless you give it one of
RayTrace's models: then no sign-in is needed and calls are billed to your credit
(RayTrace's 10% fee included), up to the sandbox's cap.

```ts
await rt.models.list();                                  // ids, tiers, billed prices, protocols
const sb = await rt.sandboxes.create({ dir: '.', model: 'claude-sonnet', maxModelSpendUsd: 25 });
const child = await sb.branch({ model: 'qwen3-coder' }); // compare models side by side (model: null = own sign-in)
await sb.getModel();                                     // model, policy, cap, spent, why calls are refused
await sb.setModel({ maxModelSpendUsd: 50 });             // or { model: 'qwen3-coder' }, { model: null }
await sb.usage();                                        // compute + model spend, by model, branch tree with test results
await rt.usage.summary({ days: 30 });                    // compute and model spend from the one balance
```

`maxModelSpendUsd: null` means no cap; leaving it out keeps the default ($25 on a new
sandbox or branch). `modelPolicy` is `pinned` (the default: background calls go to the
model's small model) or `catalog` (each request is billed as the model it names).

## Usage and keys

```js
await rt.usage.get({ days: 30 });   // credits spent and remaining
await rt.apiKeys.create('ci');      // the key is returned once
await rt.apiKeys.list();
await rt.apiKeys.revoke(id);
```

## Billing and errors

Running sandboxes are paid from prepaid credits in 15-minute blocks, and stop by themselves after 15 minutes of no activity. Failed calls throw `RayTraceError` with `status` and `code`:

| `code` | Meaning |
| --- | --- |
| `insufficient_balance` | Not enough credit for the next 15 minutes; top up on the account page |
| `recording_plan_required` | Cloud sandboxes need an Individual or Team plan |
| `no_capacity` | No room right now; retry shortly |

The full HTTP contract is in [`docs/v1-contract.md`](https://github.com/RayTrace-Inc/RayTrace/blob/main/docs/v1-contract.md).
