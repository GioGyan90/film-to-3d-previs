import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const file = path => new URL(path, import.meta.url);
const assets = {
  rig: JSON.parse(await readFile(file('public/assets/rig-map.json'), 'utf8')),
  blue: (await readFile(file('public/assets/blue.glb'))).toString('base64'),
  red: (await readFile(file('public/assets/red.glb'))).toString('base64'),
};
const referencesDir = file('public/form-references/');
let references = {};
try {
  const manifest = JSON.parse(await readFile(new URL('index.json',referencesDir),'utf8'));
  references = Object.fromEntries(await Promise.all(Object.entries(manifest).map(async ([id, entry]) => {
    const { file: image, ...description } = entry;
    if (!/^[a-z0-9-]+[.]jpg$/.test(image)) throw new Error('Invalid pose reference image: '+id);
    const buffer = await readFile(new URL(image,referencesDir));
    return [id,{...description,image:'data:image/jpeg;base64,'+buffer.toString('base64')}];
  })));
} catch (error) {
  if (error.code !== 'ENOENT' || error.path !== fileURLToPath(new URL('index.json',referencesDir))) throw error;
}
const { outputFiles } = await build({
  entryPoints: ['./src/main.js'],
  absWorkingDir: fileURLToPath(file('.')),
  bundle: true,
  minify: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  legalComments: 'inline',
});
const html = await readFile(file('index.html'), 'utf8');
const css = (await Promise.all(['src/studio.css','src/pose-alignment.css'].map(path => readFile(file(path), 'utf8')))).join('\n');
const license = await readFile(file('node_modules/three/LICENSE'), 'utf8');
await mkdir(file('dist'), { recursive: true });

async function writePage(name, experiment) {
  let payload = 'globalThis.STUDIO_ASSETS='+ JSON.stringify(assets) +';\n'
    +'globalThis.STUDIO_FORM_REFERENCES='+JSON.stringify(references)+';\n';
  if (experiment) payload += 'globalThis.STUDIO_EXPERIMENT='+ JSON.stringify(experiment) +';\n';
  const script = (payload + outputFiles[0].text).replace(/<\/script/gi, '<\\/script');
  const result = html.replace('<!-- STUDIO_STYLE -->', () => '<style>\n'+css+'\n</style>')
    .replace('<!-- STUDIO_SCRIPT -->', () => '<!-- Three.js license\n'+license+'\n-->\n<script>\n'+script+'\n</script>');
  await writeFile(file('dist/'+name), result);
  console.log('dist/'+name, Math.round(Buffer.byteLength(result)/1024)+' KiB');
}

await writePage('index.html');
const experiments = file('public/experiments/');
let folders = [];
try {
  folders = await readdir(experiments, { withFileTypes: true });
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
  if (!folder.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(folder.name)) continue;
  const experimentFolder = new URL(folder.name + '/', experiments);
  let project;
  try {
    project = JSON.parse(await readFile(new URL('scene.studio.json', experimentFolder), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') continue;
    throw error;
  }
  const movie = await readFile(new URL('reference.mp4', experimentFolder));
  let referenceVectorFrames, referenceVectorFps, referenceVectorSize;
  try {
    const data = JSON.parse(await readFile(new URL('source-keyframe-vectors.json', experimentFolder), 'utf8'));
    if (data.source === project.reference.name) {
      referenceVectorFps = data.fps;
      if ([data.width, data.height].every(value => Number.isFinite(value) && value > 0)) {
        referenceVectorSize = { width:data.width, height:data.height };
      }
      referenceVectorFrames = Object.fromEntries(data.keys.map(key => [
        key.frame, Object.fromEntries(Object.entries(key.actors).map(([role,pose]) => [role,pose.screenNodes])),
      ]));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writePage(folder.name + '.html', {
    id: folder.name,
    revision: createHash('sha256').update(JSON.stringify(project)).digest('hex').slice(0, 16),
    project,
    referenceName: project.reference.name,
    referenceVectorFrames,
    referenceVectorFps,
    referenceVectorSize,
    reference: movie.toString('base64'),
  });
}
