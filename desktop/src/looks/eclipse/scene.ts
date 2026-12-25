/**
 * Eclipse: one HDR world. A black disc with a living corona over particle mountains it lights, and a post chain with
 * radial light shafts, mip bloom, a film curve and grain. Nothing here knows about pages, the voice or the DOM:
 * `draw` is a function of its input (Stage.tsx works that out).
 */
import * as T from "three";

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

/** Where the disc hangs on the glass (cx, cy, r in CSS px), where the camera stands, and how the page tones it. */
export interface Pose {
  cx: number;
  cy: number;
  r: number;
  dist: number;
  x: number;
  y: number;
  z: number;
  pitch: number;
  yaw: number;
  roll: number;
  fov: number;
  land: number;
  calm: number;
  rays: number;
  gain: number;
  shaft: number;
  give: number;
}

/** A point of light on the disc's edge: its place on the unit circle (y up), its strength, and ember or white. */
export interface Bead {
  x: number;
  y: number;
  k: number;
  ember: number;
}
export const MAX_BEADS = 24;

export interface Frame {
  t: number;
  drift: number;
  /** idle, listening, thinking, speaking; they add up to one. */
  w: [number, number, number, number];
  level: number;
  /** The voice's level `lag` seconds ago. */
  voice: (lag: number) => number;
  /** 0 = gone, 1 = connected. */
  power: number;
  /** 1 = something waits for a yes. */
  warm: number;
  pose: Pose;
  beads: Bead[];
  /** The angle of the point of light that runs round the disc while it thinks. */
  bead: number;
  x: number;
  y: number;
}

export interface EclipseScene {
  /** Builds the shaders without holding up the window. Draw after this. */
  ready: () => Promise<unknown>;
  draw: (f: Frame) => void;
  resize: () => void;
  /** 0 = everything; each step down costs less. */
  setQuality: (step: number) => void;
  dispose: () => void;
}

const QUALITY = [
  { scale: 1, points: 1, samples: 4, coarse: false },
  { scale: 0.8, points: 0.5, samples: 4, coarse: false },
  { scale: 0.62, points: 0.25, samples: 0, coarse: true },
];
export const QUALITY_STEPS = QUALITY.length;

const LAGS = 128, LAG_STEP = 1 / 36;

const TEXNOISE = `
  uniform sampler2D noiseMap;
  float n(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f); return texture2D(noiseMap,(i+f+.5)/256.).r; }
  float clouds(vec2 p){
    mat2 m=mat2(1.59,1.23,-1.23,1.59);
    float v=.52*n(p); p=m*p; v+=.26*n(p); p=m*p; v+=.13*n(p); p=m*p; v+=.065*n(p); p=m*p;
    return v+.0325*n(p);
  }`;

/* The land. One height function, shared by the solid (which hides what is behind it) and by the points on it. */
const LAND = `
  uniform float uT,uDrift,uLevel;
  uniform vec4 uW;             // idle, listening, thinking, speaking
  uniform sampler2D uHist;     // the voice's last seconds: how far away = how long ago
  const vec2 SIZE=vec2(124.,92.);
  vec2 h2(vec2 p){ uvec2 q=uvec2(ivec2(p)+30000); q=q*1664525u+1013904223u; q.x+=q.y*1664525u; q.y+=q.x*1664525u;
    q^=q>>16u; q.x+=q.y*1664525u; q.y+=q.x*1664525u; q^=q>>16u; return vec2(q)*(2./4294967295.)-1.; }
  float gn(vec2 p){ vec2 i=floor(p),f=p-i,u=f*f*f*(f*(f*6.-15.)+10.);
    return mix(mix(dot(h2(i),f),dot(h2(i+vec2(1,0)),f-vec2(1,0)),u.x),mix(dot(h2(i+vec2(0,1)),f-vec2(0,1)),dot(h2(i+vec2(1,1)),f-vec2(1,1)),u.x),u.y); }
  float past(float lag){ return texture2D(uHist,vec2(clamp(lag/${(LAGS * LAG_STEP).toFixed(4)},0.,1.),.5)).r; }
  // s: the place in the land, w: where that is in front of the camera right now
  float land(vec2 s,vec2 w){
    float ax=s.x-4.*sin(s.y*.041+.6)-1.6*sin(s.y*.11);
    float side=smoothstep(2.,30.,abs(ax));
    vec2 q=s*.052; q+=.42*vec2(gn(q*1.2+3.1),gn(q*1.2+19.2));
    float a=gn(q+1.7),b=gn(q*2.15+vec2(5.,31.)),c=gn(q*4.4+vec2(11.,3.));
    float r1=max(0.,1.-1.75*sqrt(a*a+.0016)), r2=max(0.,1.-1.7*sqrt(b*b+.0022)), r3=1.-1.7*sqrt(c*c+.004);
    float y=side*(.6+8.6*r1*r1+3.1*r2*r1+.55*r3*r2)+(1.-side)*(.75*r2+.22*c);
    y+=1.1*sin(s.x*.16+s.y*.09+uT*.11)*(.25+.5*side)+.34*sin(s.x*.42-s.y*.31+uT*.23);
    y+=.012*abs(w.x)*abs(w.x)*.16;
    // Listening: the voice enters at the viewer's feet and rolls towards the eclipse.
    float away=length(vec2(w.x*.55,w.y-4.));
    float v=past(away*.032);
    y+=uW.y*(1.9*v*(.35+.65*smoothstep(3.,22.,away))+.32*uLevel*sin(away*1.25-uT*9.)*exp(-away*.035));
    // Speaking: it comes back the other way.
    float from=length(vec2(w.x*.6,w.y+88.));
    y+=uW.w*.85*past(from*.02);
    return y;
  }`;

export function createScene(canvas: HTMLCanvasElement): EclipseScene | null {
  // Only on a real graphics card: software rendering would draw this at a few frames a second.
  const attrs = { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: "high-performance", failIfMajorPerformanceCaveat: true } as const;
  const gl = canvas.getContext("webgl2", attrs) as WebGL2RenderingContext | null;
  if (!gl || !(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"))) return null;
  const smoothFloats = !!gl.getExtension("OES_texture_float_linear");
  const renderer = new T.WebGLRenderer({ canvas, context: gl, ...attrs });
  renderer.outputColorSpace = T.LinearSRGBColorSpace;
  renderer.autoClear = false;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(42, 1, 0.1, 500);
  const rand = rng(7);

  const bytes = Uint8Array.from({ length: 256 * 256 * 4 }, () => rand() * 256);
  const noise = new T.DataTexture(bytes, 256, 256);
  noise.wrapS = noise.wrapT = T.RepeatWrapping;
  noise.magFilter = noise.minFilter = T.LinearFilter;
  noise.needsUpdate = true;
  const histData = new Float32Array(LAGS * 4);
  const hist = new T.DataTexture(histData, LAGS, 1, T.RGBAFormat, T.FloatType);
  hist.magFilter = hist.minFilter = smoothFloats ? T.LinearFilter : T.NearestFilter;

  const U = {
    noiseMap: { value: noise }, uHist: { value: hist },
    uT: { value: 0 }, uDrift: { value: 0 }, uLevel: { value: 0 }, uW: { value: new T.Vector4(1, 0, 0, 0) },
    uTint: { value: new T.Color(1, 1, 1) }, uSun: { value: new T.Vector3(0, 0, -1) }, uPower: { value: 1 },
    uLand: { value: 1 }, uCalm: { value: 0 }, uScale: { value: 1 }, uThin: { value: 1 }, uCells: { value: new T.Vector2(330, 250) },
  };

  /* sky */
  const sky = new T.Mesh(new T.SphereGeometry(300, 48, 32), new T.ShaderMaterial({
    uniforms: U, side: T.BackSide, depthWrite: false,
    vertexShader: `varying vec3 dir; void main(){ dir=position; gl_Position=projectionMatrix*vec4(mat3(viewMatrix)*position,1.); }`,
    fragmentShader: TEXNOISE + `
      varying vec3 dir; uniform float uT,uCalm,uPower; uniform vec3 uSun,uTint;
      void main(){
        vec3 ray=normalize(dir);
        vec2 p=ray.xy*vec2(4.,8.)/max(.09,ray.y+.2);
        float t=uT*.022;
        float body=clouds(p+clouds(p*.54+t)*2.+vec2(-t,0.));
        float fray=clouds(p*2.7+body*3.);
        float cloud=pow(clamp(.25*fray+body,0.,1.),4.);
        float near=max(0.,dot(ray,uSun));
        vec3 haze=mix(vec3(.052,.043,.085),vec3(.03,.05,.1),smoothstep(-.1,.5,ray.y));
        haze+=uTint*(.16*pow(near,14.)+.6*pow(near,90.))*uPower;
        vec3 c=haze*cloud*.62;
        c*=.78; c+=uTint*uPower*(.009*pow(near,9.)+.03*pow(near,60.));
        c+=vec3(.018,.013,.036)*exp(-abs(ray.y+.01)*13.)*(.35+near);
        gl_FragColor=vec4(c*(1.-.55*uCalm),1.);
      }`,
  }));
  sky.frustumCulled = false; sky.renderOrder = -10; scene.add(sky);

  /* solid land */
  const solidGeo = new T.PlaneGeometry(1, 1, 330, 250), coarseGeo = new T.PlaneGeometry(1, 1, 190, 144);
  const solid = new T.Mesh(solidGeo, new T.ShaderMaterial({
    uniforms: U, side: T.DoubleSide,
    vertexShader: LAND + `
      uniform vec2 uCells; varying vec3 vN,vP; varying float vH;
      void main(){
        vec2 cell=SIZE/uCells;
        float z=uv.y*SIZE.y-84.+mod(uDrift,cell.y);
        vec2 w=vec2((uv.x-.5)*SIZE.x,z), s=vec2(w.x,z-uDrift);
        float e=.22, h=land(s,w), hx=land(s+vec2(e,0),w+vec2(e,0)), hz=land(s+vec2(0,e),w+vec2(0,e));
        vN=normalize(vec3(h-hx,e,h-hz)); vH=h;
        vec4 mv=viewMatrix*vec4(w.x,h-.07,w.y,1.); vP=vec3(w.x,h,w.y);
        gl_Position=projectionMatrix*mv;
      }`,
    fragmentShader: `
      uniform vec3 uSun,uTint; uniform float uPower,uT,uLand,uLevel; uniform vec4 uW; uniform sampler2D uHist;
      varying vec3 vN,vP; varying float vH;
      float past(float lag){ return texture2D(uHist,vec2(clamp(lag/${(LAGS * LAG_STEP).toFixed(4)},0.,1.),.5)).r; }
      void main(){
        vec3 N=normalize(vN), to=vP-cameraPosition; float dist=length(to); vec3 V=to/dist;
        vec3 H=normalize(uSun-V);
        float rim=pow(1.-max(0.,dot(N,-V)),4.), lit=max(0.,dot(N,uSun)+.06);
        float path=pow(max(0.,dot(N,H)),34.);
        float axis=max(0.,dot(normalize(vec3(V.x,0.,V.z)),normalize(vec3(uSun.x,0.,uSun.z))));
        float from=length(vec2(vP.x*.6,vP.z+88.));
        float wash=1.+uW.w*4.5*pow(past(from*.02),1.4);
        vec3 c=vec3(.0024,.0025,.0042);
        c+=uTint*uPower*wash*(.016*lit*lit+.07*path*pow(axis,9.)+.05*rim*lit)*uLand;
        // Thinking: the land draws its own contour lines, and thought runs outward along them.
        float lv=vH*1.55, w=fwidth(lv), l=1.-smoothstep(.6*w,1.7*w,abs(fract(lv-.5)-.5));
        l*=1.-smoothstep(.22,.6,w);
        float run=pow(.5+.5*sin(from*.17-uT*2.6),6.);
        c+=mix(vec3(.3,.3,.75),vec3(.75,.8,1.2),run)*l*(.05+.62*run)*uW.z*uLand*exp(-dist*.013);
        float fog=1.-exp(-dist*dist*.00026);
        vec3 air=vec3(.0045,.0045,.009)+uTint*uPower*.022*pow(max(0.,dot(V,uSun)),14.);
        c=mix(c,air,clamp(fog,0.,.96));
        gl_FragColor=vec4(c,1.);
      }`,
  }));
  solid.frustumCulled = false; solid.renderOrder = -5; scene.add(solid);

  /* points on the land */
  const cols = 760, rows = 470, seeds = new Float32Array(cols * rows * 3);
  // In this order the first quarter, and the first half, are each an even sample of the whole field (setQuality).
  let k = 0;
  const layers: [odd: number, row: number][][] = [[[0, 0]], [[1, 1]], [[1, 0], [0, 1]]];
  for (const layer of layers) for (const [ox, oy] of layer) for (let j = oy; j < rows; j += 2) for (let i = ox; i < cols; i += 2) {
    seeds[k++] = (i + 0.5) / cols;
    seeds[k++] = j / rows;
    seeds[k++] = rand();
  }
  const landGeo = new T.BufferGeometry();
  landGeo.setAttribute('position', new T.BufferAttribute(seeds, 3));
  const points = new T.Points(landGeo, new T.ShaderMaterial({
    uniforms: U, transparent: true, depthWrite: false, blending: T.AdditiveBlending,
    vertexShader: LAND + `
      uniform vec3 uSun,uTint; uniform float uPower,uLand,uScale,uThin; varying vec3 shade;
      void main(){
        float spice=position.z;
        float z=mod(position.y*SIZE.y+uDrift,SIZE.y)-84.;
        // The field is denser near the axis, where the light falls.
        float u=(position.x-.5)*2.; u=u*(.62+.38*u*u);
        // A little disorder with distance, or the rows beat against the pixels.
        vec2 jit=(fract(vec2(spice*91.7,spice*417.3))-.5)*vec2(.03,.035)*smoothstep(14.,34.,4.-z);
        vec2 w=vec2(u*SIZE.x*.5,z)+jit, s=vec2(w.x,z-uDrift);
        float e=.3, h=land(s,w), hx=land(s+vec2(e,0),w+vec2(e,0)), hz=land(s+vec2(0,e),w+vec2(0,e));
        vec3 N=normalize(vec3(h-hx,e,h-hz)), P=vec3(w.x,h,w.y);
        vec4 mv=viewMatrix*vec4(P,1.); gl_Position=projectionMatrix*mv;
        float dist=length(mv.xyz); vec3 V=normalize(P-cameraPosition);
        float graze=1.-abs(dot(N,V)), crest=smoothstep(.35,1.,graze);
        float glint=pow(spice,26.), row=pow(.5+.5*sin(position.y*float(${rows})*.785),4.);
        float band=gn(s*.045+40.), band2=gn(s*.09+vec2(7.,80.));
        vec3 violet=vec3(.62,.24,1.2), ice=vec3(.16,.6,1.5), silver=vec3(.95,.97,1.18);
        vec3 c=mix(violet,ice,smoothstep(-.22,.26,band));
        c=mix(c,silver,clamp(.06+.7*smoothstep(.05,.36,band2)+.4*glint,0.,1.));
        c+=vec3(.75,.25,.05)*smoothstep(.2,.42,gn(s*.06+vec2(90.,3.)))*.32*(1.-uW.y);
        float axis=pow(max(0.,dot(normalize(vec3(V.x,0.,V.z)),normalize(vec3(uSun.x,0.,uSun.z)))),10.);
        float hL=max(0.,dot(N,normalize(uSun-V)));
        float light=.17+1.25*pow(graze,4.)+.24*row+1.3*glint+uPower*axis*(.4*pow(hL,10.)+.1);
        light*=.55+.45*uPower;
        float from=length(vec2(w.x*.6,w.y+88.)), away=length(vec2(w.x*.55,w.y-4.));
        float hear=past(away*.032), say=past(from*.02);
        light*=mix(1.,.42+3.4*pow(hear,1.5),uW.y);
        c=mix(c,vec3(.13,.62,1.55),.82*uW.y);
        c=mix(c,vec3(.95,1.05,1.3),uW.y*.6*pow(hear,3.));
        light*=mix(1.,.62+4.2*pow(say,1.6),uW.w);
        c=mix(c,vec3(1.1,1.,1.28),uW.w*(.25+.45*say));
        float run=pow(.5+.5*sin(from*.17-uT*2.6),6.);
        light*=mix(1.,.24+.9*run,uW.z);
        float edge=smoothstep(0.,2.,z+84.)*(1.-smoothstep(1.,8.,z));
        shade=c*light*uThin*uLand*edge*exp(-dist*.0125)*smoothstep(1.,6.,dist)*(1.25+.95*uW.x);
        float size=(1.3+2.8*glint+.35*row+.9*crest*uW.w*say+.7*uW.y*hear)*17./max(2.,-mv.z);
        gl_PointSize=clamp(size,1.05,5.2)*uScale;
      }`,
    fragmentShader: `varying vec3 shade; void main(){ gl_FragColor=vec4(shade,1.-smoothstep(.1,.5,length(gl_PointCoord-.5))); }`,
  }));
  points.frustumCulled = false; points.renderOrder = 4; scene.add(points);

  /* stars, and motes close to the lens */
  const sp: number[] = [], sd: number[] = [];
  for (let i = 0; i < 1500; i++) {
    const a = (rand() - 0.5) * 2.6, y = rand() ** 1.2 * 1.05 - 0.08, k = 280;
    sp.push(Math.sin(a) * k, y * k, -Math.cos(a) * k); sd.push(rand());
  }
  for (let i = 0; i < 420; i++) { sp.push((rand() - 0.5) * 34, rand() * 17 - 1, -rand() * 46 + 2); sd.push(1 + rand()); }
  const dustGeo = new T.BufferGeometry();
  dustGeo.setAttribute('position', new T.Float32BufferAttribute(sp, 3));
  dustGeo.setAttribute('seed', new T.Float32BufferAttribute(sd, 1));
  const dust = new T.Points(dustGeo, new T.ShaderMaterial({
    uniforms: U, transparent: true, depthWrite: false, blending: T.AdditiveBlending,
    vertexShader: `attribute float seed; uniform float uT,uScale,uCalm,uLevel; uniform vec4 uW; uniform vec3 uTint,uSun; varying vec3 shade;
      void main(){
        vec3 p=position; float s=fract(seed*7.31), star=step(seed,1.);
        float t=uT*(.2+.3*s);
        if(star<.5){ p.x+=.6*sin(p.y+t+s*20.); p.y=mod(p.y+1.+.0125*uT,17.)-1.+.55*sin(t+60.*s); p+=vec3(0.,0.,mod(uT*.25+s*9.,9.)-4.5); }
        vec4 mv=viewMatrix*vec4(p,1.); gl_Position=projectionMatrix*mv;
        float size=star>.5 ? 1.1+2.2*pow(s,9.) : clamp(22./max(1.,-mv.z),1.4,11.)*(.4+.8*s);
        gl_PointSize=size*uScale;
        shade=(star>.5 ? mix(vec3(.7,.8,1.2),vec3(1.1,1.,.95),s)*(.08+1.2*pow(s,7.))*(.75+.25*sin(uT*1.4+s*90.)) : mix(vec3(.7,.75,1.1),uTint,.6)*(.45+.35*sin(t*3.+31.*s))*smoothstep(1.,5.,-mv.z)*.8)*(1.-.7*uCalm);
      }`,
    fragmentShader: `varying vec3 shade; void main(){ float d=length(gl_PointCoord-.5)*2.; gl_FragColor=vec4(shade,pow(max(0.,1.-d),1.6)); }`,
  }));
  dust.frustumCulled = false; dust.renderOrder = 3; scene.add(dust);

  /* the eclipse */
  const SPAN = 13;
  const E = {
    ...U, uPx: { value: 0.01 }, uStretch: { value: 1 }, uBead: { value: 0 }, uGain: { value: 1 }, uWarm: { value: 0 },
    uBeads: { value: Array.from({ length: 24 }, () => new T.Vector4()) },
  };
  const body = new T.Mesh(new T.PlaneGeometry(SPAN, SPAN), new T.ShaderMaterial({
    uniforms: E, transparent: true, depthWrite: false,
    blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor,
    vertexShader: `varying vec2 q; void main(){ q=(uv-.5)*${SPAN}.; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: TEXNOISE + `
      varying vec2 q;
      uniform float uT,uLevel,uPx,uStretch,uBead,uGain,uCalm,uWarm; uniform vec4 uW; uniform sampler2D uHist; uniform vec4 uBeads[24];
      float past(float lag){ return texture2D(uHist,vec2(clamp(lag/${(LAGS * LAG_STEP).toFixed(4)},0.,1.),.5)).r; }
      float c01(float v){ return smoothstep(.27,.72,v); }
      void main(){
        float r=length(q); if(r>${(SPAN / 2).toFixed(1)}) discard;
        vec2 m0=q/max(r,1e-4);
        float d0=r-1., d=max(0.,d0)*uStretch, s=uT*.055, K=uStretch;
        float I=uW.x,L=uW.y,Q=uW.z,S=uW.w;
        float a=atan(q.y,q.x);

        // Field lines: they leave the limb straight and lean as they climb.
        float lean=(clouds(m0*2.1*sqrt(K)+vec2(s*.5,-s*.4))-.5)*.8*d/(1.2+d)/K;
        float cs=cos(lean),sn=sin(lean); vec2 m=mat2(cs,sn,-sn,cs)*m0;
        float big=c01(clouds(m*1.65*K+vec2(7.+s*.7,-s*.5)));
        float big2=c01(clouds(m*4.2*K+vec2(-s*.8,31.)));
        float mid=c01(clouds(m*13.*K+vec2(s*1.2,r*.12-s*2.)));
        float fine=c01(clouds(m*44.*K+mid*1.2+vec2(r*.14-s*3.,9.)));
        float hair=c01(clouds(m*128.*K+fine*.8+vec2(3.,r*.2-s*4.)));
        float fil=(.16+.84*mid)*(.3+.9*fine*fine)*(.55+.7*hair);

        float breath=.5+.5*sin(uT*.78);
        float sl=.06+d*.24, say=(past(max(0.,sl-.07))+past(sl)*1.4+past(sl+.08))/3.4, sayNow=uLevel;
        float len=mix(.22,1.05,big*(.55+.45*big2));
        len*=I*(.92+.2*breath)+L*.17+Q*.42+S*(.8+.9*sayNow);
        float wide=exp(-d/max(.04,len));
        float inner=exp(-d*(5.2*I+17.*L+9.*Q+4.6*S));
        float reach=pow(1.+d,-2.6);
        float jets=S*pow(.35*big+.4*big2+.4*mid,5.)*(.12+say)*exp(-d*.5)*3.2;
        float amp=I*(.56+.09*breath)+L*.22+Q*.3+S*(.34+.5*say);
        float cor=(inner*(.55+.95*fil)*2.3+wide*reach*fil*3.3)*amp+jets*fil*2.;

        // Listening draws the light in to one taut line, and the voice plays on it like a string.
        float e=past(.02+.5*abs(sin(a*.5)));
        float wob=L*(.006+.095*e)*(sin(a*9.+uT*5.)*.5+sin(a*14.-uT*7.3)*.32+sin(a*23.+uT*11.)*.18);
        float px=uPx;
        float ringW=max(1.1*px,(.02*I+.0085*L+.012*Q+.02*S)/pow(K,.65));
        float off=d0-ringW*.6-max(0.,wob)-L*.012*uLevel;
        float ring=exp(-abs(off)/ringW)*(2.4*I+(6.5+6.*uLevel)*L+.75*Q+(2.6+2.6*sayNow)*S)*(.72+.42*fine*mid+.2*L);
        float halo=L*exp(-max(0.,off)*26.)*(.55+1.4*uLevel);
        // Sound arriving: rings of it close on the disc.
        float av=past((1.9-d)*.52), arrive=L*pow(av,3.6)*smoothstep(1.9,.9,d)*exp(-d*1.1)*(.3+.75*fine)*(.6+.4*hair)*smoothstep(.03,.3,d);

        vec3 silver=vec3(1.,.985,1.04), lav=vec3(.62,.6,1.18), ice=vec3(.13,.6,1.5), iceHot=vec3(.72,1.08,1.45);
        vec3 tipI=mix(silver,lav,smoothstep(.1,1.5,d)*.85), tipS=mix(vec3(1.08,1.,.98),vec3(.78,.7,1.22),smoothstep(.05,2.2,d));
        vec3 tint=tipI*I+mix(iceHot,ice,smoothstep(0.,.14,d))*L+mix(silver,vec3(.5,.55,1.2),smoothstep(0.,.5,d))*Q+tipS*S;
        vec3 col=tint*cor+(silver*(I+Q+S)+iceHot*L)*ring+ice*(halo*2.+arrive*.62);
        // A little ember: prominences standing on the limb.
        float prom=smoothstep(.6,.86,clouds(m0*6.5*K+vec2(s*.6,50.)))*exp(-d*24.)*(.4+fine);
        col+=vec3(2.3,.62,.26)*prom*(.8*I+.7*Q+1.25*S*(1.+sayNow));

        // Thinking: the moon slips a hair off the sun, and the gap runs round the limb.
        float past0=0.;
        if(Q>.001){
          float ang=uBead; vec2 b=vec2(cos(ang),sin(ang));
          float gap=dot(m0,b), behind=mod(ang-a,6.28318)/6.28318;
          float cres=pow(max(0.,.5+.5*gap),14.), trail=pow(1.-behind,5.)*.9+cres;
          float edge=exp(-abs(d0-.006)/(max(px,.009/pow(K,.6))*(1.+1.6*cres)));
          col+=vec3(1.05,1.02,1.12)*edge*trail*7.5*Q;
          col+=mix(vec3(1.5,.55,.2),vec3(.7,.75,1.3),smoothstep(.02,.22,d))*exp(-d*9.)*trail*.55*Q*(.5+fil);
          vec2 bp=q-b*1.008; float bd=length(bp)*pow(K,.6);
          float ray=dot(bp,b)*pow(K,.6), acr=dot(bp,vec2(-b.y,b.x))*pow(K,.6);
          float gem=26.*exp(-bd*bd*620.)+3.4*exp(-bd*13.)+.34*exp(-bd*3.4);
          gem+=2.6*exp(-abs(acr)*70.)*exp(-abs(ray)*2.6)+2.2*exp(-abs(ray)*70.)*exp(-abs(acr)*3.4);
          col+=mix(vec3(1.35,.8,.5),vec3(1.05,1.02,1.12),exp(-bd*7.))*gem*Q*(.9+.1*sin(uT*7.));
          past0=Q*(26.*exp(-bd*bd*620.)+3.*exp(-bd*13.)+.12*exp(-bd*3.));
        }
        // Something waits for a yes: the light goes to ember.
        col=mix(col,dot(col,vec3(.3,.5,.2))*vec3(1.75,.86,.42),.8*uWarm);
        col*=uGain*smoothstep(${(SPAN / 2).toFixed(1)},3.4,r);

        float cover=1.-smoothstep(-.6*px,.9*px,d0);
        // Earthshine: the dark side is not quite nothing.
        float z=sqrt(max(0.,1.-r*r));
        float maria=clouds(q*2.2+vec2(4.,9.))*.6+clouds(q*7.+3.)*.4;
        vec3 disc=vec3(.0022,.0024,.0042)*(.25+1.1*maria)*(.25+.75*z)*(1.-.6*uCalm);
        vec3 inside=disc+(col*.0+vec3(1.,.98,1.05)*past0*.55*exp(-max(0.,-d0)*6.));
        col=mix(col,inside,cover);

        // Activity: one bead of light on the limb for each thing that happened.
        for(int i=0;i<24;i++){ vec4 B=uBeads[i]; if(B.z<.004) continue;
          vec2 bp=(q-B.xy*(1.+.5*px))/px; float al=dot(bp,vec2(-B.y,B.x)), ou=dot(bp,B.xy);
          float bd=length(vec2(al,ou*1.35)), k=B.z;
          float g=9.*exp(-bd*bd/(5.+13.*k))+.75*k*exp(-bd/(7.+9.*k))+k*.5*exp(-abs(al)/(1.2+k))*exp(-max(0.,ou)/(22.+60.*k))*step(-1.5,ou);
          g*=mix(1.,.3+.7*exp(-max(0.,-ou)/3.),step(ou,0.));
          col+=mix(vec3(1.,1.,1.1),mix(vec3(2.1,.72,.24),vec3(1.5,1.1,.85),exp(-bd/5.)),B.w)*g*min(1.,.35+k);
        }
        gl_FragColor=vec4(col,cover);
      }`,
  }));
  body.renderOrder = 1; body.frustumCulled = false;
  // Writes depth, so that when the disc comes close it really does stand in front of the land.
  const plug = new T.Mesh(new T.CircleGeometry(0.998, 640), new T.MeshBasicMaterial({ color: 0x000000 }));
  plug.renderOrder = -6; plug.frustumCulled = false;
  const eclipse = new T.Group(); eclipse.add(body, plug); scene.add(eclipse);

  /* ---------- post ---------- */
  const targets: T.WebGLRenderTarget[] = [];
  const target = (o: T.RenderTargetOptions = { depthBuffer: false }) => {
    const t = new T.WebGLRenderTarget(1, 1, { type: T.HalfFloatType, ...o });
    targets.push(t);
    return t;
  };
  const main = target({ samples: 4 });
  const bright = target(), rayA = target(), rayB = target();
  const mips = Array.from({ length: 6 }, () => target()), ups = Array.from({ length: 5 }, () => target());
  const quadCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1), quad = new T.Mesh<T.PlaneGeometry, T.ShaderMaterial>(new T.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const pass = <U extends Record<string, T.IUniform>>(uniforms: U, fragmentShader: string) => ({
    u: uniforms,
    material: new T.ShaderMaterial({
      uniforms,
      depthTest: false,
      depthWrite: false,
      vertexShader: `varying vec2 st; void main(){ st=uv; gl_Position=vec4(position.xy,0.,1.); }`,
      fragmentShader: "varying vec2 st;" + fragmentShader,
    }),
  });
  const src = () => ({ value: null as T.Texture | null }), num = (value = 0) => ({ value }), vec = () => ({ value: new T.Vector2() });
  const pBright = pass({ src: src(), texel: vec() }, `uniform sampler2D src; uniform vec2 texel;
    vec3 g(vec2 o){ vec3 c=min(texture2D(src,st+o*texel).rgb,vec3(24.)); float l=max(c.r,max(c.g,c.b)); return c*max(0.,l-.42)/max(l,1e-4)/(1.+.05*l); }
    void main(){ gl_FragColor=vec4((g(vec2(.5,.5))+g(vec2(-.5,.5))+g(vec2(.5,-.5))+g(vec2(-.5,-.5)))*.25,1.); }`);
  const pRay = pass({ src: src(), light: vec(), stride: num(), decay: num(1) }, `uniform sampler2D src; uniform vec2 light; uniform float stride,decay;
    void main(){ vec2 d=st-light; vec3 c=vec3(0.); float k=1.,w=0.;
      for(int i=0;i<8;i++){ c+=texture2D(src,light+d*exp(-stride*float(i))).rgb*k; w+=k; k*=decay; }
      gl_FragColor=vec4(c/w,1.); }`);
  const pDown = pass({ src: src(), texel: vec() }, `uniform sampler2D src; uniform vec2 texel; vec3 s(float x,float y){ return texture2D(src,st+vec2(x,y)*texel).rgb; }
    void main(){ gl_FragColor=vec4(s(0.,0.)*.125+(s(-2.,2.)+s(2.,2.)+s(-2.,-2.)+s(2.,-2.))*.03125
      +(s(0.,2.)+s(-2.,0.)+s(2.,0.)+s(0.,-2.))*.0625+(s(-1.,1.)+s(1.,1.)+s(-1.,-1.)+s(1.,-1.))*.125,1.); }`);
  const pUp = pass({ src: src(), base: src(), texel: vec(), k: num(1) }, `uniform sampler2D src,base; uniform vec2 texel; uniform float k; vec3 s(float x,float y){ return texture2D(src,st+vec2(x,y)*texel).rgb; }
    void main(){ vec3 c=s(0.,0.)*4.+(s(-1.,0.)+s(1.,0.)+s(0.,1.)+s(0.,-1.))*2.+s(-1.,1.)+s(1.,1.)+s(-1.,-1.)+s(1.,-1.);
      gl_FragColor=vec4(c/16.*k+texture2D(base,st).rgb,1.); }`);
  const pFinal = pass({ frame: src(), bloom: src(), rays: src(), power: num(1), glow: num(1), time: num(), reach: num(0.5), disc: { value: new T.Vector4() } }, `
    uniform sampler2D frame,bloom,rays; uniform float power,glow,time,reach; uniform vec4 disc;
    vec3 film(vec3 x){ return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.); }
    void main(){
      vec2 e=st-.5; float vig=1.-1.05*dot(e,e);
      // Glow falls on the air in front of the disc, but only just: the black has to stay black.
      float rr=length((gl_FragCoord.xy-disc.xy)/disc.z), in01=1.-smoothstep(1.-3.5/disc.z,1.-.5/disc.z,rr); float keep=1.-disc.w*in01;
      float fall=.12+.88*exp(-max(0.,rr-1.)*reach);
      vec3 c=texture2D(frame,st).rgb+(texture2D(bloom,st).rgb*glow+texture2D(rays,st).rgb*power*fall)*keep;
      c=pow(film(c*vig*.92),vec3(.4545))+vec3(.012,.015,.023)*(1.-.6*in01);
      float g=fract(52.9829189*fract(dot(gl_FragCoord.xy+floor(mod(time,60.)*24.)*vec2(5.588,3.17),vec2(.06711056,.00583715))));
      gl_FragColor=vec4(c+(g-.5)*.024,1.);
    }`);
  const run = (p: { material: T.ShaderMaterial }, to: T.WebGLRenderTarget | null) => {
    quad.material = p.material;
    renderer.setRenderTarget(to);
    renderer.render(quad, quadCam);
  };

  let W = 1, H = 1, pw = 1, ph = 1, quality = 0;
  function resize() {
    W = Math.max(1, canvas.clientWidth);
    H = Math.max(1, canvas.clientHeight);
    const density = Math.min(devicePixelRatio * 1.16, Math.sqrt(2400000 / (W * H)), 1.75) * QUALITY[quality]!.scale;
    pw = Math.max(2, Math.floor(W * density));
    ph = Math.max(2, Math.floor(H * density));
    renderer.setSize(pw, ph, false);
    main.setSize(pw, ph);
    let w = pw >> 1, h = ph >> 1;
    for (const t of [bright, rayA, rayB]) t.setSize(w, h);
    mips.forEach((t, i) => {
      w = Math.max(2, w >> 1);
      h = Math.max(2, h >> 1);
      t.setSize(w, h);
      ups[i]?.setSize(w, h);
    });
    camera.aspect = W / H;
    U.uScale.value = (ph / 1044) * Math.sqrt(H / 900);
  }

  function setQuality(step: number) {
    quality = Math.max(0, Math.min(QUALITY.length - 1, step));
    const q = QUALITY[quality]!;
    landGeo.setDrawRange(0, Math.floor(cols * rows * q.points));
    U.uThin.value = q.points ** -0.7; // fewer points, each a little brighter: the land stays about as bright
    solid.geometry = q.coarse ? coarseGeo : solidGeo;
    U.uCells.value.set(q.coarse ? 190 : 330, q.coarse ? 144 : 250);
    if (main.samples !== q.samples) {
      main.dispose();
      main.samples = q.samples;
    }
    resize();
  }

  const ndc = new T.Vector3(), forward = new T.Vector3(), look = new T.Euler(0, 0, 0, "YXZ");

  function draw(f: Frame) {
    const p = f.pose, [i, l, q, s] = f.w;
    U.uT.value = f.t;
    U.uDrift.value = f.drift;
    U.uLevel.value = f.level;
    U.uW.value.set(i, l, q, s);
    for (let k = 0; k < LAGS; k++) histData[k * 4] = f.voice(k * LAG_STEP);
    hist.needsUpdate = true;
    camera.fov = p.fov;
    camera.position.set(p.x + f.x * 0.5, p.y + f.y * 0.28, p.z);
    look.set(p.pitch + f.y * 0.006, p.yaw - f.x * 0.011, p.roll);
    camera.quaternion.setFromEuler(look);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    // The disc is placed where the page wants it on the glass, at its own distance in the world.
    const cx = p.cx - f.x * p.r * 0.05 * p.give, cy = p.cy + f.y * p.r * 0.04 * p.give;
    ndc.set((cx / W) * 2 - 1, 1 - (cy / H) * 2, 0.5).unproject(camera).sub(camera.position).normalize();
    U.uSun.value.copy(ndc);
    eclipse.position.copy(camera.position).addScaledVector(ndc, p.dist / ndc.dot(camera.getWorldDirection(forward)));
    eclipse.quaternion.copy(camera.quaternion);
    eclipse.scale.setScalar((p.r * 2 * Math.tan((p.fov * Math.PI) / 360) * p.dist) / H);
    E.uPx.value = 1 / p.r;
    E.uStretch.value = Math.max(0.8, Math.pow(p.r / 104, 0.74));
    E.uBead.value = f.bead;
    E.uGain.value = p.gain * (0.3 + 0.7 * f.power);
    E.uWarm.value = f.warm;
    E.uBeads.value.forEach((u, k) => {
      const b = f.beads[k];
      if (b) u.set(b.x, b.y, b.k, b.ember);
      else u.set(0, 0, 0, 0);
    });
    const warm = f.warm * 0.8;
    U.uTint.value.setRGB(
      (0.92 * i + 0.2 * l + 0.62 * q + 1.02 * s) * (1 - warm) + 1.45 * warm,
      (0.94 * i + 0.72 * l + 0.62 * q + 0.95 * s) * (1 - warm) + 0.78 * warm,
      (1.1 * i + 1.45 * l + 1.05 * q + 1.12 * s) * (1 - warm) + 0.5 * warm,
    );
    U.uPower.value = ((0.95 + 0.08 * Math.sin(f.t * 0.78)) * i + (0.55 + 0.6 * f.level) * l + 0.45 * q + (0.75 + 1.7 * f.level) * s) * (0.25 + 0.75 * f.power);
    U.uLand.value = p.land * (0.55 + 0.45 * f.power);
    U.uCalm.value = p.calm;

    renderer.setRenderTarget(main);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(scene, camera);
    pBright.u.src.value = main.texture;
    pBright.u.texel.value.set(1 / pw, 1 / ph);
    run(pBright, bright);

    const lx = cx / W, ly = 1 - cy / H, R = pRay.u, span = -Math.log(1 - p.shaft);
    const shafts = (from: T.WebGLRenderTarget, to: T.WebGLRenderTarget, stride: number, decay: number) => {
      R.src.value = from.texture;
      R.stride.value = stride;
      R.decay.value = decay;
      run(pRay, to);
    };
    R.light.value.set(lx, ly);
    shafts(bright, rayA, span / 512, 1);
    shafts(rayA, rayB, span / 64, 1);
    shafts(rayB, rayA, span / 8, 0.86);

    let last = bright;
    for (const m of mips) {
      pDown.u.src.value = last.texture;
      pDown.u.texel.value.set(1 / last.width, 1 / last.height);
      run(pDown, m);
      last = m;
    }
    const gain = [1, 0.95, 0.9, 0.82, 0.72];
    for (let k = 4; k >= 0; k--) {
      pUp.u.src.value = last.texture;
      pUp.u.base.value = mips[k]!.texture;
      pUp.u.texel.value.set(1 / last.width, 1 / last.height);
      pUp.u.k.value = gain[k]!;
      run(pUp, ups[k]!);
      last = ups[k]!;
    }
    const F = pFinal.u;
    F.frame.value = main.texture;
    F.bloom.value = ups[0]!.texture;
    F.rays.value = rayA.texture;
    F.time.value = f.t;
    F.glow.value = 0.085 * (1 - 0.35 * p.calm);
    F.power.value = p.rays * (0.42 * i + 0.2 * l + 0.42 * q + (0.26 + 0.42 * f.level) * s);
    F.reach.value = (0.52 * Math.max(0.6, p.r / 104)) / (1 + 0.6 * s);
    F.disc.value.set(lx * pw, ly * ph, (p.r / H) * ph, 0.97 - 0.45 * q);
    run(pFinal, null);
  }

  function ready() {
    const flat = new T.Scene();
    for (const p of [pBright, pRay, pDown, pUp, pFinal]) flat.add(new T.Mesh(quad.geometry, p.material));
    return Promise.all([renderer.compileAsync(scene, camera), renderer.compileAsync(flat, quadCam)]);
  }

  function dispose() {
    for (const t of targets) t.dispose();
    for (const o of [sky, solid, points, dust, body, plug, quad] as T.Mesh[]) {
      o.geometry.dispose();
      (o.material as T.Material).dispose();
    }
    for (const g of [solidGeo, coarseGeo]) g.dispose();
    for (const p of [pBright, pRay, pDown, pUp, pFinal]) p.material.dispose();
    noise.dispose();
    hist.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
  return { ready, draw, resize, setQuality, dispose };
}
