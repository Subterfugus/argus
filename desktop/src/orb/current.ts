/**
 * Current, the particle sphere on Home. Each latitude has its own stream of dots.
 * Keep the samples fixed so changing the voice state never reshuffles the surface.
 */
function streams() {
  const points: number[] = [];
  let seed = 27;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let row = 0; row < 116; row++) {
    const latitude = ((row + 0.5) * Math.PI) / 116;
    const count = Math.round(254 * Math.pow(Math.sin(latitude), 0.92));
    for (let i = 0; i < count; i++) {
      const angle = (2 * Math.PI * (i + 0.025 * (row % 2))) / count;
      points.push(angle, latitude, random(), random(), random());
    }
  }
  return new Float32Array(points);
}

/** The caller owns the program and the bound buffer, as for the smaller orbs. */
export function bindCurrent(gl: WebGLRenderingContext, program: WebGLProgram) {
  const vertices = streams();
  const count = vertices.length / 5;
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  const pos = gl.getAttribLocation(program, "a_pos");
  const grain = gl.getAttribLocation(program, "a_grain");
  gl.enableVertexAttribArray(pos);
  gl.enableVertexAttribArray(grain);
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 20, 0);
  gl.vertexAttribPointer(grain, 3, gl.FLOAT, false, 20, 8);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);
  const haze = gl.getUniformLocation(program, "u_haze");
  const pointer = gl.getUniformLocation(program, "u_pointer");
  return (x: number, y: number) => {
    gl.uniform2f(pointer, x, y);
    // Two passes over the same positions. Only the particles emit light.
    gl.uniform1i(haze, 1);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.uniform1i(haze, 0);
    gl.drawArrays(gl.POINTS, 0, count);
  };
}

export const CURRENT_VERT = /* glsl */ `
precision highp float;
attribute vec2 a_pos;
attribute vec3 a_grain;
uniform float u_time, u_level, u_energy, u_dim, u_warm;
uniform vec2 u_res, u_pointer;
uniform vec3 u_accent;
uniform bool u_haze;
varying vec3 light;

mat2 turn(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
float peak(float x, float power) { return pow(clamp(.5 + .5*x, 0., 1.), power); }

void main() {
  float v = a_pos.y;
  float t = u_time + 2.8;
  float tau = t * .45;
  float voice = clamp(u_level + (u_energy - .4) * .42, 0., 1.);
  float u = a_pos.x + .65*sin(3.*v - .33*tau) + .43*cos(2.*v + .3*tau) + tau*.38;
  float rare = pow(a_grain.z, 32.);
  float salt = pow(a_grain.x, 13.);
  float s = sin(v);

  // Gather the rows into folds before projecting onto the sphere.
  float fold = sin(2.*u + 3.8*v - tau) + .67*sin(3.*u - 4.6*v + tau*.81) + .31*sin(4.*u + 5.8*v + tau*.62);
  float ruffle = sin(7.*u + 7.*v - tau*1.17) + .34*cos(8.*u - 9.*v + .91*tau);
  float tide = sin(5.37*v + .84*sin(2.*u + .91*tau) + .76*cos(3.*u - .46*tau) - .81*tau);
  float wave = cos(8.*v + 2.*sin(2.*u - tau) + 1.32*cos(3.*u + .41*tau) - 1.53*tau);
  float h = v + .185*s*fold + .162*s*tide + .017*ruffle*s;
  float inflate = voice * (.026 + .044*wave + .024*tide);
  float rad = .983 + (.011*fold + .007*ruffle + .011*wave)*s + .006*cos(5.*v - tau) + inflate;
  rad += .004*a_grain.y + .27*rare*(.52 + .48*cos(t*1.53 + a_grain.y*27.))*(1. + .48*voice);
  vec3 p = vec3(sin(h)*sin(u), cos(h), sin(h)*cos(u)) * rad;
  p.xz = turn(.4 + .3*u_pointer.x + .06*sin(tau)) * p.xz;
  p.yz = turn(.19 + .2*u_pointer.y + .21*cos(.65*tau)) * p.yz;
  p.xy = turn(.52 + .13*cos(.72*tau) + .15*u_pointer.x) * p.xy;
  float lens = 1. / (1. - .092*p.z);
  gl_Position = vec4(p.xy * lens * .72, 0., 1.);

  float band = peak(cos(39.*v + .65*sin(3.*u + tau) - 1.4*tau), 5.);
  float key = peak(tide, 5.);
  float lace = peak(wave, 8.);
  float facing = smoothstep(-.4, .51, p.z);
  float sweep = .5 + .5*sin(3.*u + 2.*v - .31*tau + 2.*p.y);
  float sparkle = peak(cos(14.*a_grain.y + t*2. + u), 3.);
  vec3 c = mix(vec3(.10,.36,1.14), vec3(.70,.38,1.13), sweep);
  c = mix(c, vec3(.18,.69,1.06), clamp(.38 - .57*p.x + .3*cos(4.*v - tau), 0., 1.));
  // Ice uses the original blue and violet range. Other themes tint the streams
  // before adding the same silver crests and the warm approval signal.
  float tint = smoothstep(.0, .2, distance(u_accent, vec3(143.,211.,255.) / 255.));
  c = mix(c, mix(u_accent*u_accent, u_accent, sweep), tint);
  c = mix(c, vec3(1., .49 + .24*sweep, .19), u_warm);
  c += vec3(.7,.51,.32)*key + vec3(.39,.37,.27)*lace;
  c = mix(c, vec3(.89,.94,1.07), .64*salt + .22*band);
  float value = .32 + .63*key + .36*lace + .68*band + .9*salt + .21*a_grain.y;
  value *= .068 + .92*facing;
  value *= .61 + .58*sparkle + .18*voice;
  value *= .82 + .18*cos(7.*v + u + tau);
  value *= (1. - .36*rare) * (1. - .65*u_dim);
  float middle = peak(cos(9.*p.y - 1.6*sin(3.6*p.x - .5*tau) + .67*cos(4.*p.z + .41*tau) + .92*tau), 3.4)
    * smoothstep(.32, .83, p.z);
  light = (c + vec3(.39,.33,.21)*middle) * value * (1. + .73*middle + .13*facing);
  float size = (2.41 + .82*a_grain.y + .54*middle + .44*key + .62*band + 1.02*salt + 1.6*rare)
    * (u_res.y * .36 / 218.) * lens;
  light *= min(1., size*size / (1.55*1.55));
  gl_PointSize = max(1.55, size);
  if (u_haze) {
    light *= .024;
    gl_PointSize = size * 6.8;
  }
}
`;

export const CURRENT_FRAG = /* glsl */ `
precision highp float;
varying vec3 light;
uniform bool u_haze;
void main() {
  vec2 d = gl_PointCoord - .5;
  float a = u_haze ? exp(-20. * dot(d,d)) : 1. - smoothstep(.105, .49, length(d));
  vec3 rgb = min(light, vec3(1.)) * a;
  gl_FragColor = vec4(rgb, max(max(rgb.r, rgb.g), rgb.b));
}
`;

/** Software rendering for machines without WebGL. Fewer points, no scattering pass. */
export function drawCurrent2d(
  ctx: CanvasRenderingContext2D,
  { time, level, energy, warm, dim, accent }: {
    time: number; level: number; energy: number; warm: number; dim: number; accent: number[];
  },
) {
  const w = ctx.canvas.width;
  const t = (time + 2.8) * 0.45;
  const radius = w * 0.36 * (1 + 0.055 * level);
  const colour = warm > 0.5 ? "#ffc985" : `rgb(${accent.map((v) => Math.round(v * 255)).join(",")})`;
  ctx.clearRect(0, 0, w, w);
  ctx.save();
  ctx.translate(w / 2, w / 2);
  ctx.rotate(-0.55);
  ctx.globalCompositeOperation = "lighter";
  for (let row = 0; row < 82; row++) {
    const v = ((row + 0.5) * Math.PI) / 82;
    const s = Math.sin(v);
    const count = Math.round(92 * s);
    ctx.fillStyle = row % 8 === 0 ? "#eef3ff" : colour;
    for (let i = 0; i < count; i++) {
      const u = ((i + 0.5) / count - 0.5) * Math.PI;
      const wave = Math.sin(5.37 * v + 0.84 * Math.sin(2 * u + t) - t);
      const h = v + s * (0.185 * Math.sin(2 * u + 3.8 * v - t) + 0.162 * wave);
      const size = w * (0.003 + 0.0012 * wave + 0.001 * level);
      ctx.globalAlpha = (0.48 + 0.24 * wave + 0.24 * energy) * (1 - 0.65 * dim);
      ctx.fillRect(radius * Math.sin(h) * Math.sin(u), -radius * Math.cos(h), size, size);
    }
  }
  ctx.restore();
}
