import { makeStage } from '../src/stage.js';
import { samplePose,sampleCamera,validateProject } from '../src/timeline.js';

globalThis.createStudioRenderer = async input => {
  const project=validateProject(input);
  const container=document.getElementById('stage');
  const stage=makeStage(container,()=>{});
  stage.applyProps(project.props);
  await stage.loadAssets();
  // Wait for the ResizeObserver to initialize the WebGL framebuffer.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  globalThis.drawStudioFrame = frame => {
    for (const [role,rig] of Object.entries(stage.actorByRole)) rig.apply(samplePose(project,role,frame));
    stage.draw({
      mode:'shot', frame, camera:sampleCamera(project,frame), clean:true,
      aspect:container.clientWidth/container.clientHeight,
    });
    return stage.canvas.toDataURL('image/png').split(',')[1];
  };
};

