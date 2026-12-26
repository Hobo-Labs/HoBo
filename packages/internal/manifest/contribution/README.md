# @hobo/manifest-contribution

Describes an app that someone outside HoBo wrote. The public catalog and an
organization's private catalog read the same file. This package only reads
text. It never fetches, installs or runs the app.

```ts
import { appCommands, readContributedApp } from "@hobo/manifest-contribution";

const check = readContributedApp(text);
if (check.ok) console.log(appCommands(check.app, "hobo").start);
else for (const { path, message } of check.problems) console.log(path, message);
```

## The file

`data-models/contributed_app.cue` holds the rules. Start from the
[example](data-models/fixtures/valid/hello-card.json).

| Field | What to write |
| --- | --- |
| `schemaVersion` | `hobo.contributed-app/v1`. Any other version is refused. |
| `id`, `title`, `outcome` | A short ID, the name, and what someone gets. |
| `version` | The app's own version, such as `1.0.0`. |
| `contributor`, `support` | Who wrote it, and where people get help. |
| `folder` | The folder to install, or `.` for the whole repository. |
| `source` | The repository and full commit that hold the folder. Leave it out when the folder sits beside the file. |
| `requirements`, `settings` | What people need, and the choices they make. |
| `credentials`, `generatedSecrets` | Secrets people already have, and random values made for this install. Write `owner://NAME`, never a value. Names that start with `HOBO_` are HoBo's own. |
| `data` | What the app stores or sends, and where it goes. |
| `targets`, `health` | Where it runs, with at least one health check for each target. |
| `firstUse`, `outputs` | The first steps, and what people get to connect with. |
| `teardown` | What removal deletes and what it keeps. |
| `notices` | The license of the app and of anything it includes. |

## What it refuses

Each problem names its field, as in `/health needs a probe for "computer"`.

- Unknown fields, so a file can't call itself verified or add a setup command.
- A test result. Only a run that HoBo recorded can mark an app as tested.
- “Verified”, “certified”, “official” or “endorsed” in the app's or the
  contributor's name, and names that mix look-alike letters. A name can still
  mislead, so a person reviews every app.
- HTML, links that aren't `https`, and folders outside the app.
- Anything that looks like a credential. The message never repeats it.
- Files longer than 20,000 characters.

The file holds no commands. `appCommands` writes them from `source` and
`folder`. The start command stops if it can't get the reviewed commit, so it
never starts a newer version by mistake.
