export const VERT = /* glsl */ `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`;

/**
 * Orb fragment shader. Output is premultiplied alpha so the orb composites over the
 * transparent overlay window and the dark UI alike.
 */
export const FRAG = /* glsl */ `
precision highp float;
uniform vec2 u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_swirl;
uniform float u_ripple;
uniform float u_level;
uniform float u_warm;
uniform float u_dim;
uniform vec3 u_accent;
uniform vec3 u_deep;

// Simplex 3D noise — Ian McEwan, Ashima Arts (MIT).
vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1.0/6.0,1.0/3.0);
  const vec4 D=vec4(0.0,0.5,1.0,2.0);
  vec3 i=floor(v+dot(v,C.yyy));
  vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);
  vec3 l=1.0-g;
  vec3 i1=min(g.xyz,l.zxy);
  vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;
  vec3 x2=x0-i2+C.yyy;
  vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
  float n_=0.142857142857;
  vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.0*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);
  vec4 y_=floor(j-7.0*x_);
  vec4 x=x_*ns.x+ns.yyyy;
  vec4 y=y_*ns.x+ns.yyyy;
  vec4 h=1.0-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);
  vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.0+1.0;
  vec4 s1=floor(b1)*2.0+1.0;
  vec4 sh=-step(h,vec4(0.0));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;
  vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);
  vec3 p1=vec3(a0.zw,h.y);
  vec3 p2=vec3(a1.xy,h.z);
  vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
  vec4 m=max(0.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0);
  m=m*m;
  return 42.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}

float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }

void main(){
  vec2 p = (gl_FragCoord.xy - 0.5*u_res) / (0.5*min(u_res.x,u_res.y));
  float r = length(p);
  float a = atan(p.y, p.x);
  float t = u_time;
  float lvl = u_level;

  // Living boundary: slow breath + low-frequency wobble, ripples scale with level.
  float breath = 0.018*sin(t*1.25) + 0.008*sin(t*0.53+1.7);
  vec2 ca = vec2(cos(a), sin(a));
  float n1 = snoise(vec3(ca*1.2, t*0.45));
  float n2 = snoise(vec3(ca*2.8 + 3.0, t*1.6));
  float baseR = 0.54;
  float R = baseR * (1.0 + breath + lvl*0.11*u_ripple + n1*0.012 + n2*0.03*lvl*u_ripple);
  float d = r - R;
  float px = 2.0 / min(u_res.x, u_res.y);
  float inside = 1.0 - smoothstep(-px*1.2, px*1.2, d);

  vec3 accent = u_accent;
  vec3 warmC = vec3(0.957, 0.788, 0.529);
  vec3 tint = mix(accent, warmC, u_warm);
  float e = u_energy;

  // Body: dark glass with a luminous rim and an internal swirl.
  vec2 q = p / R;
  float qr = clamp(length(q), 0.0, 1.0);
  float z = sqrt(max(0.0, 1.0 - qr*qr));
  float ang = t*(0.12 + 0.35*u_swirl);
  mat2 rot = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
  vec2 qs = rot * q;
  float warp = snoise(vec3(qs*1.1, t*0.18));
  float s1 = snoise(vec3(qs*1.7 + vec2(warp*0.9, -warp*0.6), t*0.22));
  float s2 = snoise(vec3(rot*qs*2.3 + 7.0, t*0.4));
  float swirlV = clamp((s1*0.65 + s2*0.35)*0.5 + 0.5, 0.0, 1.0);
  float bands = smoothstep(0.42, 0.95, swirlV);

  vec3 deep = u_deep;
  vec3 body = deep;
  body += tint * (0.05 + 0.10*e) * z;
  body += tint * bands * (0.06 + 0.42*u_swirl) * (0.35 + 0.65*e) * (0.4 + 0.6*z);
  float rim = pow(1.0 - z, 2.6);
  body += tint * rim * (0.35 + 1.05*e + 0.5*lvl);
  // soft key light, upper left
  float spec = smoothstep(0.62, 0.0, length(q - vec2(-0.34, 0.40)));
  body += mix(vec3(1.0), accent, 0.3) * spec*spec * (0.07 + 0.12*e);
  // inner bloom with level
  body += tint * (1.0 - qr) * lvl * (0.22 + 0.25*u_ripple);

  // Outside: crisp luminous edge + wide soft glow + listening ripples.
  float dOut = max(d, 0.0);
  float edge = exp(-abs(d) / (px*1.6 + 0.004)) * (0.35 + 0.65*e);
  float glow = exp(-dOut * (8.5 - 3.5*e)) * (0.12 + 0.40*e + 0.32*lvl);
  float wave = pow(0.5 + 0.5*sin(dOut*58.0 - t*7.0), 8.0) * exp(-dOut*7.0) * lvl * u_ripple * 0.55;
  float aOut = clamp(glow + wave, 0.0, 1.0) * (1.0 - inside);

  vec3 col = body * inside + tint * aOut + tint * edge * 0.55;
  float alpha = clamp(inside + aOut + edge*0.55, 0.0, 1.0);

  // Offline / off: desaturate and dim.
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, vec3(lum) * vec3(0.92, 0.96, 1.0), u_dim*0.75) * (1.0 - u_dim*0.4);
  alpha *= (1.0 - u_dim*0.25);

  // Fade the glow to zero before the canvas edge, dither to kill banding.
  float fade = 1.0 - smoothstep(0.72, 1.0, r);
  col *= fade; alpha *= fade;
  col += (hash(gl_FragCoord.xy + t) - 0.5) / 255.0 * alpha;

  gl_FragColor = vec4(min(col, vec3(alpha)), alpha);
}
`;
