import { readFile } from 'node:fs/promises';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ActorRig } from '../src/rig.js';

export const roles = ['blue','red'];
const assetFile = name => new URL('../public/assets/'+name,import.meta.url);

async function assets() {
  const [map,...models] = await Promise.all([
    readFile(assetFile('rig-map.json'),'utf8'),
    ...roles.map(role => readFile(assetFile(role+'.glb'))),
  ]);
  return { rig:JSON.parse(map), models };
}

export async function embedAssets() {
  const { rig,models } = await assets();
  return { rig,...Object.fromEntries(roles.map((role,i) => [role,models[i].toString('base64')])) };
}

export async function loadActors() {
  const { rig,models } = await assets();
  const loader = new GLTFLoader();
  return Promise.all(roles.map(async (role,i) => {
    const bytes=models[i];
    const gltf=await loader.parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
    const config=rig[role] ?? rig.roles?.[role] ?? rig.actors?.[role];
    return new ActorRig(role,gltf.scene,config);
  }));
}

