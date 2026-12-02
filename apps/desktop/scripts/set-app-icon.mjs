import { readFile, writeFile } from 'node:fs/promises';
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit';

const executablePath = process.argv[2];
const artwork = await readFile(new URL('../src/renderer/brand/app-icon.ico', import.meta.url));
const icons = Data.IconFile.from(artwork).icons.map(item => item.data);
if (!icons.length) throw new Error('The application icon contains no images.');

// The upstream signature is invalidated by branding. The packaging script signs the final copy.
const executable = NtExecutable.from(await readFile(executablePath), { ignoreCert: true });
const resources = NtExecutableResource.from(executable);
const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
if (!groups.length) throw new Error('The Electron executable contains no application icon group.');
for (const { id, lang } of groups) {
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons);
}
resources.outputResource(executable);
await writeFile(executablePath, Buffer.from(executable.generate()));
