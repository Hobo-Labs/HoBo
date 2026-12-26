import type { ExportManifest } from "./_generated/cue/nod_export/types.js";
import { archiveName, backupFolder } from "./export-archive.mts";

const day = (at: number) => new Date(at).toISOString();

export function exportGuide({
	archive,
	capturedAtMs,
	images,
	recoveryEntry,
	source: { repository, revision, tree },
}: ExportManifest) {
	return `# Restore your Nod on another computer

You do not need HoBo for this. You need Nod's public source code, Docker and
the \`age\` tool.

- Backup taken: ${day(capturedAtMs)}
- Nod source: ${repository}
- Revision: ${revision}
- Tree: ${tree}
- Encrypted backup: \`${archiveName}\`, ${archive.bytes} bytes
- Recovery key: the entry \`${recoveryEntry}\` in your own secret store

The backup holds your conversations, files, browser sessions and saved
credentials. Whoever has the file and the recovery key can read all of it.

## 1. Get the recovery key

Open your secret store yourself, on a computer that you trust, and find the
entry above. Its value is the passphrase of the backup. Do not send it by email
or chat, and never keep it in the same place as this folder.

## 2. Prepare the new computer

Use Linux on AMD64 with at least two CPU cores, 8 GB of memory and 50 GB of
disk. Install Git, OpenSSL, Docker Engine 25 or newer with Compose, and \`age\`
(https://github.com/FiloSottile/age).

Check this folder. Every line must end in \`OK\`:

\`\`\`sh
sha256sum -c SHA256SUMS
\`\`\`

Download exactly the Nod version that made the backup:

\`\`\`sh
git clone ${repository} nod-restored
cd nod-restored
git checkout ${revision}
git rev-parse 'HEAD^{tree}'
\`\`\`

The last command must print \`${tree}\`.

Build Nod now, while your old Nod still runs. This is the slowest step.
The three values are placeholders that only the build uses:

\`\`\`sh
cd deployment/self-host
NOD_AUTH_TOKEN=build NOD_VAULT_KEY=build NOD_POSTGRES_PASSWORD=build \\
  NOD_ENV_FILE=/dev/null docker compose build
\`\`\`

To skip the build, copy the images from your old computer instead. Do this only
between your own computers. On the old one:

\`\`\`sh
docker image save nod-server:${revision} \\
  nod-browser:${revision} \\
  nod-workspace:${revision} | gzip > nod-images.tar.gz
\`\`\`

On the new one, run \`docker load < nod-images.tar.gz\`. The old computer had
these image identifiers:

- nod-server: \`${images.server}\`
- nod-browser: \`${images.browser}\`
- nod-workspace: \`${images.workspace}\`

## 3. Restore

Go to the folder that holds \`${archiveName}\`. The next command asks for the
recovery key and unpacks the backup into a private folder:

\`\`\`sh
umask 077
age -d ${archiveName} | tar -x
\`\`\`

If \`age\` reports an error, delete \`${backupFolder}\` and do not use it. A
wrong key gives you nothing.

Go back to \`nod-restored/deployment/self-host\`. Do not run \`setup.sh\`.
Restore with Nod's own command, into a project name that you have not used:

\`\`\`sh
sh restore.sh /absolute/path/${backupFolder} nod-restored
\`\`\`

This loads the data and leaves Nod stopped.

## 4. Keep it stopped until you switch

**Two running copies both act on your schedules and connected channels.** Do not
start the new Nod while the old one runs.

Review \`.env\` in this folder:

- If you copied the images, add \`NOD_IMAGE_TAG=${revision}\`.
- \`NOD_AUTH_TOKEN\` is new. Your old token does not work here.
- Never change \`NOD_VAULT_KEY\`. It opens your saved credentials.
- \`PORT\` and \`NOD_PUBLIC_URL\` are those of the old computer. Nod listens only on
  this computer unless you change \`NOD_BIND_ADDRESS\`.
- Usage sharing, feedback, email registration and tracing are off.

To check the data without starting Nod, start only the database:

\`\`\`sh
docker compose up -d --wait postgres
docker compose exec -T postgres psql -U nod -d nod -Atc 'SELECT count(*) FROM messages'
docker compose stop postgres
\`\`\`

Work done in the old Nod after ${day(capturedAtMs)} is not in this backup. To take
everything, make a new backup, stop the old Nod right after it, make a new
export and restore that one. \`restore.sh\` needs a fresh checkout each time, also
after a restore that failed. Clone the source again into another folder, as in
step 2, and choose another project name. The build is then quick, because
Docker keeps the finished steps.

## 5. Switch

1. Stop the old Nod with \`hobo down\` in its folder. If you no longer have HoBo,
   stop its containers with Docker. Check that they do not start again.
2. Start the new one. After a build, run:

   \`\`\`sh
   docker compose up -d --wait
   \`\`\`

   After copying the images, add \`--no-build\`.
3. Open an SSH tunnel from your own computer, and open the address in
   \`NOD_PUBLIC_URL\`:

   \`\`\`sh
   ssh -L 4312:127.0.0.1:4312 owner@new-computer
   \`\`\`

4. Sign in with \`NOD_AUTH_TOKEN\` from the new \`.env\`.
5. Check a conversation, a file and a Vault item that you know. Review your
   schedules.
6. Connect a model. The local model that HoBo ran is not part of Nod.

This Nod can reach the internet. The one that HoBo ran could not.

If something is wrong, run \`docker compose stop\` here before you start the old
Nod again.

## 6. Clean up

1. Delete the unpacked \`${backupFolder}\` folder. It holds your keys unencrypted.
2. Revoke the export with HoBo, or delete \`${archiveName}\` everywhere and replace
   the value of \`${recoveryEntry}\` in your secret store.
3. To replace the sign-in token later, put the output of \`openssl rand -hex 32\`
   in \`NOD_AUTH_TOKEN\` and run \`docker compose up -d --wait server\`.
4. Change passwords and app connections that the old computer could read, if
   other people can use that computer.
5. Keep the old Nod stopped until you trust the new one. Then delete its
   containers and volumes, its backups and its owner store entries. Keep
   \`NOD_VAULT_KEY\` for as long as you keep an old backup.
6. If you rented the old computer, delete the server, its disks, snapshots,
   reserved addresses and backups at the provider. A server that is only
   switched off can still cost money. Read the provider's next invoice to check
   that nothing remains.

## License

\`LICENSE\` and \`NOTICE\` are Nod's own. This folder contains no Nod software.
`;
}
