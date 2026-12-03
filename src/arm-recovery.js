import { LIMB_ALIGNMENT_CHAINS, readJointDirection, readWristAlignment } from './joint-alignment.js';
import { chestFacing } from './pose-review.js';

export function readArmRecovery(rig, side) {
  const chain = LIMB_ALIGNMENT_CHAINS.find(item=>item.middle==='forearm'+side);
  const arm = readJointDirection(rig,chain);
  const wrist = readWristAlignment(rig,side);
  const chest = rig.nodes.get('chest');
  const forward = chestFacing(rig);
  if (!arm || !wrist || !chest || !forward) return null;
  const fist = arm.tip.clone().addScaledVector(wrist.fingers,arm.limbLength*.09);
  const depth = point => point.clone().sub(arm.origin).dot(forward) / arm.limbLength;
  return {
    flex:arm.flex, below:(arm.center.y-fist.y)/arm.limbLength,
    depth:depth(fist), grip:rig.pose.fists?.[side] ?? 0,
    wristBend:wrist.bend, wristTwist:Math.abs(wrist.twist),
    elbow:chest.worldToLocal(arm.center.clone()).divideScalar(arm.limbLength),
    fist:chest.worldToLocal(fist).divideScalar(arm.limbLength),
  };
}

// Review a chosen low-fist beat. In the following move, only the path and joint
// shape are checked, since the next pose can intentionally raise or open the hand.
export function armRecoveryIssues(state, settled, previous = null, fps = 24) {
  if (!state) return [];
  const issues = [];
  const flag = (id,message,severity) => issues.push({id,message,score:1+severity});
  if (state.flex < -3) flag('bend','肘部反向屈曲',-state.flex/12);
  if (state.wristBend > 51) flag('wrist','手腕折角 '+Math.round(state.wristBend)+'°',(state.wristBend-51)/30);
  if (state.wristTwist > 42) flag('twist','手腕与前臂相对旋转 '+Math.round(state.wristTwist)+'°',(state.wristTwist-42)/35);
  if (settled) {
    if (state.flex >= -3 && state.flex < 22) flag('bend','归位时肘部接近伸直',(22-state.flex)/30);
    if (state.below < .04) flag('height','归位拳位过高，低拳应落在肘下',(.04-state.below)*4);
    if (state.depth < -.22) flag('depth','归位拳退到躯干后方',(-.22-state.depth)*4);
    if (state.grip < .64) flag('grip','归位手尚未收拢成拳',(.64-state.grip)*2);
  } else if (state.depth < -.45) {
    flag('depth','起手过渡中拳位绕到肩后过深',(-.45-state.depth)*4);
  }
  if (previous?.delta > 0) {
    const { state:before, delta, older } = previous;
    const step = state.fist.clone().sub(before.fist);
    const scale = 24 / fps;
    const travel = Math.max(step.length(),state.elbow.distanceTo(before.elbow)) / (delta * scale);
    if (travel > .33) flag('travel','肘腕相对躯干的位移过快',travel/.33-1);
    if (older) {
      const lastStep = before.fist.clone().sub(older.fist);
      if (Math.min(step.length(),lastStep.length()) >= .04*scale && step.angleTo(lastStep) > 2.25) {
        flag('route','拳位在相邻子帧急折回摆',.25);
      }
    }
  }
  return issues;
}
