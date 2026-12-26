# Your private Nod installation

Whoever runs this server is its hosting operator. If that is not you, ask them who can sign in to the host and how long they keep backups. Your conversations, tasks, files and browser sessions stay on this host when you stop the Bindle. Anyone with your sign-in token, a signed-in browser session or administrative control of this host can access your assistant. Use only a trusted browser and a private connection. Keep the token private.

HoBo backs up this installation only when you or the operator start a backup or a schedule. A backup contains your conversations and saved credentials. It is encrypted, and HoBo deletes it only after enough newer ones exist. You can also export a backup to a computer without HoBo. The export is encrypted with its own key, which stays in your owner store. Copies that you retrieve, and copies made in another way, remain until someone deletes them.

The selected model, Qwen3.5-2B, runs locally. Your assistant, workspace and browser have no internet connection. Connected apps, hosted models and external websites are unavailable. You can work with local files, write, plan and chat without giving Nod access to your email, calendar or contacts. Review the model's answers before relying on them.

A different Nod server can connect apps. By default, managed app requests and results then pass through n8n's connection service and Composio. Connecting your own n8n is also optional. A hosted model receives your conversation and what Nod reads for you.

For new owners, Nod starts with usage sharing on and conversation traces off. HoBo turns both off on this server, along with feedback delivery, email registration and remote tracing. Nothing is sent even if a sharing switch reads on. Review your choices under Settings → Privacy & data. These defaults come from [Nod’s privacy guide](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/trust/privacy.md), read on December 23, 2026. Nod 0.11.4 keeps them.

[Nod privacy guide](https://nod.n8n.io/docs/trust/privacy/) · [Nod terms](https://n8n.io/legal/nod-terms-of-use/)
