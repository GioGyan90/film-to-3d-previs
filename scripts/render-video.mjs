import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants } from 'node:fs';
import { copyFile,mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { embedAssets } from './studio-assets.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));

export async function renderProject(project,{output,width,height,browser,ffmpeg}) {
  if (extname(output).toLowerCase() !== '.mp4') throw new Error('输出文件扩展名应为 .mp4');
  const [script,assets] = await Promise.all([
    build({absWorkingDir:root,entryPoints:['scripts/render-page.js'],bundle:true,format:'iife',write:false,target:'es2022'}),
    embedAssets(),
  ]);
  const executablePath = browser ?? process.env.STUDIO_BROWSER;
  const ffmpegPath = ffmpeg ?? process.env.STUDIO_FFMPEG ?? 'ffmpeg';
  const work = await mkdtemp(join(tmpdir(),'studio-render-'));
  const tempFile = join(work,'result.mp4');
  let renderer;
  try {
    renderer = await chromium.launch({
      headless:true, executablePath,
      args:['--use-angle=swiftshader','--enable-unsafe-swiftshader'],
    });
    const page = await renderer.newPage({viewport:{width,height},deviceScaleFactor:1});
    await page.setContent('<!doctype html><meta charset="utf-8"><style>html,body,#stage{margin:0;width:100%;height:100%;overflow:hidden}canvas{display:block}</style><div id="stage"></div>');
    await page.evaluate(resources => { globalThis.STUDIO_ASSETS=resources; },assets);
    await page.addScriptTag({content:script.outputFiles[0].text});
    await page.evaluate(scene => globalThis.createStudioRenderer(scene),project);
    async function* frames() {
      for (let frame=1;frame<=project.frameCount;frame++) {
        const png=await page.evaluate(f => globalThis.drawStudioFrame(f),frame);
        yield Buffer.from(png,'base64');
      }
    }
    const encoder=spawn(ffmpegPath,[
      '-v','error','-f','image2pipe','-framerate',String(project.fps),'-vcodec','png','-i','pipe:0',
      '-an','-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart',tempFile,
    ],{stdio:['pipe','ignore','inherit'],windowsHide:true});
    const closed=new Promise((ok,fail) => {
      encoder.once('error',fail);
      encoder.once('close',code => code===0 ? ok() : fail(new Error('FFmpeg 编码失败，退出码 '+code)));
    });
    try {
      await Promise.all([closed,pipeline(Readable.from(frames()),encoder.stdin)]);
    } catch (error) {
      encoder.kill();
      throw error;
    }
    await copyFile(tempFile,resolve(output),constants.COPYFILE_EXCL);
  } finally {
    try {
      await renderer?.close();
    } finally {
      await rm(work,{recursive:true,force:true});
    }
  }
}

