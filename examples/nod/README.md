# Chat with your own Nod assistant

Deploy [Nod](https://nod.n8n.io/), n8n’s personal assistant, as a single
[HoBo Bindle](src/bindle.ts). Open the native Nod interface and try asking it
to turn some meeting notes into a checklist. The model runs on your CPU.
You don’t need a hosted model account.

This local edition can chat and work with files. Its browser and workspace
have no network access, so web research, connected apps, external sites and
hosted models are unavailable. Only this machine can reach the sign-in page.
Use synthetic data when trying it out.

## Start the assistant

Use a single-owner Linux amd64 machine with Docker Engine 28 or newer,
Compose v2, Git, tar, Node 24 and [HoBo](../../README.md#quickstart).
Allow 50 GB of free disk for the model, images and builds. A machine with
16 GB RAM and four or more CPU cores is recommended. Keep port 4311 free.

1. From a trusted checkout, review the [local services](local.compose.json)
   and [preparation script](prepare.mts). The restricted runtime proxy needs
   the host Docker socket. Docker administrators can access this installation,
   including its credentials. Use a dedicated host you control.
2. Connect your [owner store](../../docs/development/agent-tooling.md) for
   the absolute path to this directory, using HoBo MCP’s
   `choose_secret_store` with family `cd`. Sign in through your private
   owner channel. The store holds the sign-in token, database password
   and encryption key for this project.
3. Run these commands from the repository root. Use the same HoBo home
   and project directory for every command.

```sh
cd examples/nod
export HOBO_HOME="${HOBO_HOME:-$HOME/.hobo}"
node prepare.mts --approve-local --home "$HOBO_HOME"
hobo doctor
hobo up
```

Preparation downloads and verifies the model and proxy, builds the three Nod
images from the pinned upstream commit and records your approval outside the
project. It prints the name of the sign-in entry. HoBo starts the services,
creates the owner entries on first deployment and waits for readiness.
Recheck the files and repeat preparation if the approved assets change.

4. Open [Nod on this computer](http://127.0.0.1:4311/). Copy the value of
   the printed sign-in entry from your owner store into Nod’s access form.
   Keep it out of chat and the terminal. Finish onboarding with the local
   **Qwen3.5-2B** model. You can skip connecting accounts.
5. Ask “Which meeting is earlier, Friday at 4 pm or Friday at 2 pm?”
   Expect 2 pm. Reload the page and check that the conversation persists.
   The first answer can take several minutes on CPU. This small model can make
   mistakes. Review answers before relying on them.

Run `hobo down` in the same directory to stop the services. The five named
volumes keep conversations, files, installed tools and browser data.
Run `hobo up` again to resume. Keep backups of the volumes and your original
owner entries together. A different project path identifies a new installation.
If credentials are missing, reconnect the same store and recover the original
entries from its history.

## Use a prepared machine offline

If you already have trusted local images from the pinned build, supply the
original model file and the pinned upstream proxy. This mode verifies assets
without pulling images, downloading files or rebuilding. The model stays in
place and must be readable by UID 1000.

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" --offline \
  --model /opt/models/Qwen3.5-2B-Q4_K_M.gguf \
  --proxy /opt/nod/deployment/self-host/docker-proxy.mjs
hobo up
```

## What runs locally

The [Nod server](https://github.com/n8n-io/nod/tree/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5)
uses Postgres and controls the browser and workspace through upstream’s
[restricted Docker proxy](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/deployment/self-host/docker-proxy.mjs).
Only that proxy mounts the socket. Its allowlist enforces the restriction.
The read-only mount alone cannot limit Docker API operations. The workspace
and browser use Docker’s `none` networking mode, which removes the need for
upstream’s privileged firewall service. Internal networks isolate the server,
storage and inference. Only ingress publishes a port, on loopback.

[llama.cpp](https://github.com/ggml-org/llama.cpp) serves the
[Qwen3.5-2B Q4_K_M model](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae).
The [model adapter](src/model-api.mts) exposes the configured context size
to Nod and forwards streaming replies. The [privacy notice](owner.md)
explains what stays on the host. See Nod’s
[license](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/LICENSE)
and [notices](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/NOTICE)
for upstream terms.
