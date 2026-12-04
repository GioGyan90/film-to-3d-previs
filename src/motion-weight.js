// All masses here are relative weights for animation rigs. Distances use scene units.
export function contactImpulse({gap, maxGap, intersects, closingSpeed, masses, response, maxSpeed}) {
  if (intersects || gap > maxGap || closingSpeed <= 0) return null;
  const [a, b] = masses;
  const impulse = Math.min(closingSpeed * response / (1 / a + 1 / b), maxSpeed * Math.min(a, b));
  return { impulse, velocity: [-impulse / a, impulse / b] };
}

// Exact step of a critically damped constraint returning toward the authored pose.
// The final taper reunites the layer with the original keys at the end of the beat.
export function settleOffset(velocity, seconds, hz, duration) {
  if (seconds < 0 || seconds >= duration) return 0;
  const angular = 2 * Math.PI * hz;
  const x = Math.min(1, (duration - seconds) / (duration * .4));
  const taper = x * x * (3 - 2 * x);
  return velocity * seconds * Math.exp(-angular * seconds) * taper;
}
