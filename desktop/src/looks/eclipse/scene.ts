/**
 * Eclipse: one HDR world. A black disc with a living corona over particle mountains it lights, and a post chain with
 * radial light shafts, mip bloom, a film curve and grain. The shapes were made once, by dev/eclipse-bake.mjs, and are
 * loaded from baked/; what's worked out here is what moves: the camera, the light, the voice's waves over the land.
 * Nothing here knows about pages, the voice or the DOM: `draw` is a function of its input (Stage.tsx works that out).
 */
import * as T from "three";
import { terrain, type Grid } from "./terrain";
import landUrl from "./baked/land.bin?url";
import broadUrl from "./baked/corona-broad.png?url";
import fineUrl from "./baked/corona-fine.png?url";
import skyUrl from "./baked/sky.png?url";
import moonUrl from "./baked/moon.png?url";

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
  /** The way in: 0 = dark, 1 = all there. */
  show: number;
  /** 1 = something waits for a yes. */
  warm: number;
  /** 0 = original lighting, 1 = chosen colour. */
  theme: number;
  /** Sphere colour in sRGB, each channel from 0 to 1. */
  accent: [number, number, number];
  pose: Pose;
  beads: Bead[];
  /** The angle of the point of light that runs round the disc while it thinks. */
  bead: number;
  x: number;
  y: number;
}

export interface EclipseScene {
  /** Loads the baked files and builds the shaders, without holding up the window. Draw after this. */
  ready: () => Promise<unknown>;
  draw: (f: Frame) => void;
  resize: () => void;
  /** 0 = everything; each step down costs less. */
  setQuality: (step: number) => void;
  dispose: () => void;
}

/** `sharp`: drawn this many times finer than the screen each way, then brought down. `points`: how much of the land's dots. */
const QUALITY = [
  { sharp: 2, points: 1 },
  { sharp: 1.5, points: 0.85 },
  { sharp: 1, points: 0.6 },
  { sharp: 0.7, points: 0.3 },
];
/** Never more than this many pixels, whatever the screen: 1080p at its finest. */
const MOST = 8_600_000;

const LAGS = 128, LAG_STEP = 1 / 36;
/** The land in front of the camera reaches from here... to `NEAR`, just behind it. */
const FAR = -136, NEAR = 8;
/** Beyond `BEND` it curves away, so its end lies under the horizon and the mountains rise from behind it bit by bit. */
const BEND = -66, CURVE = 0.0095;
/** How much of the dust a place `z` keeps: far off, points crowd into the same pixels. The shader has the same line. */
const kept = (z: number, points: number) => points * (1 - 0.35 * Math.min(1, Math.max(0, (-z - 18) / 60)));

const PAST = `
  uniform sampler2D uHist;     // the voice's last seconds: how far away = how long ago
  float past(float lag){ return texture2D(uHist,vec2(clamp(lag/${(LAGS * LAG_STEP).toFixed(4)},0.,1.),.5)).r; }`;

/* What the land does right now, over its baked shape: a slow swell, and the voice. Height, and its slope in x and z. */
const LIVE = PAST + `
  uniform float uT,uLevel,uBase;
  uniform vec4 uW;             // idle, listening, thinking, speaking
  uniform vec4 uSize;          // the land's length and width, its lowest point and its height
  float heard(float d){ return 1.9*past(d*.032)*(.35+.65*smoothstep(3.,22.,d))+.32*uLevel*sin(d*1.25-uT*9.)*exp(-d*.035); }
  vec3 live(vec2 w,float s){
    float k=6.28318531/uSize.x, ax=w.x-4.*sin(s*k+.6)-1.6*sin(s*k*3.);
    float m=.275+.55*smoothstep(2.,30.,abs(ax)), a=w.x*.16+s*k*3.+uT*.11, b=w.x*.42-s*k*9.+uT*.23;
    vec3 o=vec3(m*sin(a)+.34*sin(b),m*.16*cos(a)+.143*cos(b),m*k*3.*cos(a)-.34*k*9.*cos(b));
    float gone=max(0.,${BEND.toFixed(1)}-w.y); o+=vec3(-gone*gone,0.,2.*gone)*${CURVE};
    // Listening: the voice enters at the viewer's feet and rolls towards the eclipse.
    if(uW.y>.001){ vec2 d=vec2(w.x*.55,w.y-4.); float r=length(d), v=heard(r);
      o+=uW.y*vec3(v,(heard(r+.4)-v)/.4*d*vec2(.55,1.)/max(r,.05)); }
    // Speaking: it comes back the other way.
    if(uW.w>.001){ vec2 d=vec2(w.x*.6,w.y+88.); float r=length(d), v=past(r*.02);
      o+=uW.w*.85*vec3(v,(past((r+.4)*.02)-v)/.4*d*vec2(.6,1.)/max(r,.05)); }
    return o;
  }`;

async function buildTerrain(grid: Grid): Promise<ReturnType<typeof terrain>> {
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL("./terrain.worker.ts", import.meta.url), { type: "module" });
    return await new Promise<ReturnType<typeof terrain>>((resolve, reject) => {
      worker!.onmessage = e => resolve(e.data);
      worker!.onerror = worker!.onmessageerror = reject;
      worker!.postMessage(grid);
    });
  } catch {
    return terrain(grid);
  } finally {
    worker?.terminate();
  }
}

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
  const map = (wrapS: T.Wrapping, wrapT: T.Wrapping, soft = 1) => {
    const t = new T.Texture();
    Object.assign(t, { wrapS, wrapT, flipY: false, minFilter: T.LinearMipmapLinearFilter, anisotropy: soft });
    return t;
  };
  const maps = {
    broad: map(T.RepeatWrapping, T.RepeatWrapping), fine: map(T.RepeatWrapping, T.RepeatWrapping), sky: map(T.RepeatWrapping, T.RepeatWrapping, 4), moon: map(T.ClampToEdgeWrapping, T.ClampToEdgeWrapping),
  };
  const histData = new Float32Array(LAGS * 4);
  const hist = new T.DataTexture(histData, LAGS, 1, T.RGBAFormat, T.FloatType);
  hist.magFilter = hist.minFilter = smoothFloats ? T.LinearFilter : T.NearestFilter;

  const U = {
    uHist: { value: hist }, uSky: { value: maps.sky },
    uT: { value: 0 }, uLevel: { value: 0 }, uW: { value: new T.Vector4(1, 0, 0, 0) },
    uBase: { value: 0 }, uSize: { value: new T.Vector4(184, 200, 0, 1) },
    uTheme: { value: 0 }, uAccent: { value: new T.Color() }, uTint: { value: new T.Color() }, uSun: { value: new T.Vector3(0, 0, -1) }, uPower: { value: 1 },
    uLand: { value: 1 }, uCalm: { value: 0 }, uScale: { value: 1 }, uPoints: { value: 1 }, uShow: { value: 1 }, uEdge: { value: 1 },
  };
  // The alpha of the picture says how much is land close by, where the light shafts should be faint.
  const adds = { transparent: true, depthWrite: false, blending: T.CustomBlending, blendSrc: T.SrcAlphaFactor, blendDst: T.OneFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor } as const;

  /* sky */
  const sky = new T.Mesh(new T.SphereGeometry(300, 48, 32), new T.ShaderMaterial({
    uniforms: U, side: T.BackSide, depthWrite: false,
    vertexShader: `varying vec3 dir; void main(){ dir=position; gl_Position=projectionMatrix*vec4(mat3(viewMatrix)*position,1.); }`,
    fragmentShader: `
      varying vec3 dir; uniform float uT,uCalm,uPower; uniform vec3 uSun,uTint; uniform sampler2D uSky;
      void main(){
        vec3 ray=normalize(dir);
        vec2 p=ray.xy*vec2(4.,8.)/max(.09,ray.y+.2);
        float t=uT*.022;
        float turn=texture2D(uSky,(p*.5+vec2(t,t))/16.).r-.5;
        float body=texture2D(uSky,(p+turn*1.6+vec2(-t,0.))/16.).r;
        vec2 edge=texture2D(uSky,(p+turn*1.1+vec2(-t*.55,t*.35))/16.).gb;
        float cloud=pow(clamp(.27*edge.x+body,0.,1.),4.)+.16*pow(edge.y,3.);
        float near=max(0.,dot(ray,uSun));
        vec3 haze=mix(vec3(.052,.043,.085),vec3(.03,.05,.1),smoothstep(-.1,.5,ray.y));
        haze+=uTint*(.16*pow(near,14.)+.6*pow(near,90.))*uPower;
        vec3 c=haze*cloud*.62;
        c*=.78; c+=uTint*uPower*(.009*pow(near,9.)+.03*pow(near,60.));
        c+=vec3(.018,.013,.036)*exp(-abs(ray.y+.01)*13.)*(.35+near);
        gl_FragColor=vec4(c*(1.-.55*uCalm),0.);
      }`,
  }));
  // Opaque surfaces have written depth by now. The sky cannot contribute behind them.
  sky.frustumCulled = false; sky.renderOrder = -4; scene.add(sky);

  /* solid land: it hides what's behind it */
  const solidGeo = new T.BufferGeometry();
  const solid = new T.Mesh(solidGeo, new T.ShaderMaterial({
    uniforms: U, side: T.DoubleSide,
    vertexShader: LIVE + `
      attribute vec2 spot,corner,bend; varying vec3 vN,vP; varying float vH;
      void main(){
        float z=spot.y-uBase${FAR.toFixed(1)}; vec2 w=vec2(spot.x,z);
        vec3 o=live(w,spot.y); float h=uSize.z+corner.x*uSize.w+o.x;
        vec2 g=bend*SLOPE+o.yz;
        vN=vec3(-g.x,1.,-g.y); vH=h; vP=vec3(w.x,h,w.y);
        gl_Position=projectionMatrix*viewMatrix*vec4(w.x,h-.1,w.y,1.);
      }`,
    fragmentShader: PAST + `
      uniform vec3 uSun,uTint; uniform float uPower,uT,uLand,uTheme; uniform vec4 uW;
      varying vec3 vN,vP; varying float vH;
      void main(){
        vec3 to=vP-cameraPosition; float dist=length(to); vec3 V=to/dist;
        vec3 N=normalize(vN);
        vec3 H=normalize(uSun-V);
        float rim=pow(1.-max(0.,dot(N,-V)),4.), lit=max(0.,dot(N,uSun)+.06);
        float path=pow(max(0.,dot(N,H)),34.);
        float axis=max(0.,dot(normalize(vec3(V.x,0.,V.z)),normalize(vec3(uSun.x,0.,uSun.z))));
        float from=length(vec2(vP.x*.6,vP.z+88.));
        float wash=1.+uW.w*4.5*pow(past(from*.02),1.4);
        vec3 c=vec3(.0024,.0025,.0042);
        c+=uTint*uPower*wash*(.016*lit*lit+.07*path*pow(axis,9.)+.05*rim*lit)*uLand;
        // Thinking: the land draws its own contour lines, and thought runs outward along them.
        if(uW.z>.001){
          float lv=vH*1.55, w=fwidth(lv), l=1.-smoothstep(.6*w,1.7*w,abs(fract(lv-.5)-.5));
          l*=1.-smoothstep(.22,.6,w);
          float run=pow(.5+.5*sin(from*.17-uT*2.6),6.);
          vec3 contour=mix(vec3(.3,.3,.75),vec3(.75,.8,1.2),run);
          c+=mix(contour,mix(uTint*.65,uTint+.15,run),uTheme)*l*(.05+.62*run)*uW.z*uLand*exp(-dist*.013);
        }
        float fog=1.-exp(-dist*dist*.00026);
        vec3 air=vec3(.0045,.0045,.009)+uTint*uPower*.022*pow(max(0.,dot(V,uSun)),14.);
        c=mix(c,air,clamp(fog,0.,.96));
        gl_FragColor=vec4(c,exp(-dist*.022));
      }`,
  }));
  solid.frustumCulled = false; solid.renderOrder = -5; scene.add(solid);

  /* the dust on it: a stretch of land at a time, so what's out of sight costs nothing */
  const pointsMat = new T.ShaderMaterial({
    uniforms: U, ...adds,
    vertexShader: LIVE + `
      attribute vec4 place,tint; attribute vec2 bend;
      uniform vec3 uSun,uTint; uniform float uPower,uLand,uScale,uPoints,uShow,uTheme; varying vec3 shade; varying float vA;
      void main(){
        float s=place.z*uSize.x, z=mod(s-uBase,uSize.x)${FAR.toFixed(1)}, order=place.w*ORDERS;
        float keep=uPoints*(1.-.35*clamp((-z-18.)/60.,0.,1.)), here=clamp((keep*1.1-order)*10.,0.,1.);
        if(z>${NEAR.toFixed(1)}||here<=0.){ gl_Position=vec4(2.,2.,2.,1.); gl_PointSize=1.; shade=vec3(0.); vA=0.; return; }
        float spice=fract(place.w*65535.*.61803398875);
        vec2 w=vec2((place.x-.5)*uSize.y,z), g=bend*SLOPE;
        // A little disorder, more with distance, or the rows beat against the pixels.
        float x1=abs(place.x-.5)*2., u=x1*(2.2-1.2*x1); u-=(u*(.45+.55*u*u)-x1)/(.45+1.65*u*u); u-=(u*(.45+.55*u*u)-x1)/(.45+1.65*u*u);
        vec2 cell=vec2(CELL_X*(.45+1.65*u*u),CELL_Z), jit=(fract(vec2(spice*91.7,spice*417.3))-.5)*(.08+.3*smoothstep(20.,50.,-z))*cell;
        w+=jit;
        vec3 o=live(w,s+jit.y); float h=uSize.z+place.y*uSize.w+dot(g,jit)+o.x; g+=o.yz;
        vec3 N=normalize(vec3(-g.x,1.,-g.y)), P=vec3(w.x,h,w.y);
        vec4 mv=viewMatrix*vec4(P,1.); gl_Position=projectionMatrix*mv;
        // Leave a generous margin at the edges. Outside it the point will be clipped anyway.
        if(gl_Position.w<=0. || any(greaterThan(abs(gl_Position.xy),vec2(1.1*gl_Position.w+1.)))){
          gl_PointSize=1.; shade=vec3(0.); vA=0.; return;
        }
        float dist=length(mv.xyz); vec3 V=normalize(P-cameraPosition);
        float graze=1.-abs(dot(N,V)), crest=smoothstep(.35,1.,graze), glint=pow(spice,26.);
        vec3 c=tint.rgb*1.6;
        float axis=pow(max(0.,dot(normalize(vec3(V.x,0.,V.z)),normalize(vec3(uSun.x,0.,uSun.z)))),10.);
        float hL=max(0.,dot(N,normalize(uSun-V)));
        float light=.17+1.25*pow(graze,4.)+.24*tint.a+1.3*glint+uPower*axis*(.4*pow(hL,10.)+.1);
        light*=.55+.45*uPower;
        float from=length(vec2(w.x*.6,w.y+88.)), away=length(vec2(w.x*.55,w.y-4.));
        float hear=uW.y==0.?0.:past(away*.032), say=uW.w==0.?0.:past(from*.02);
        light*=mix(1.,.42+3.4*pow(hear,1.5),uW.y);
        c=mix(c,mix(vec3(.13,.62,1.55),uTint,uTheme),.82*uW.y);
        vec3 crestLight=mix(vec3(.95,1.05,1.3),mix(uTint,vec3(1.2),.65),uTheme);
        c=mix(c,crestLight,uW.y*.6*pow(hear,3.));
        light*=mix(1.,.62+4.2*pow(say,1.6),uW.w);
        c=mix(c,mix(vec3(1.1,1.,1.28),uTint,uTheme),uW.w*(.25+.45*say));
        float run=uW.z==0.?0.:pow(.5+.5*sin(from*.17-uT*2.6),6.);
        light*=mix(1.,.24+.9*run,uW.z);
        float edge=smoothstep(0.,24.,z-(${FAR.toFixed(1)}))*(1.-smoothstep(1.,8.,z));
        shade=c*light*uLand*edge*exp(-dist*.0125)*smoothstep(1.,6.,dist)*(1.25+.95*uW.x);
        // At the start they light up one by one, from the horizon to the viewer's feet.
        shade*=smoothstep(0.,.3,uShow*1.75-.45*fract(spice*37.7)-clamp((z+70.)/75.,0.,1.));
        // A point too small for the pixels is drawn wider and fainter, so it glides instead of blinking.
        float size=clamp((1.3+2.8*glint+.35*tint.a+.9*crest*uW.w*say+.7*uW.y*hear)*17./max(2.,-mv.z),1.,6.)*uScale, wide=max(size,2.);
        gl_PointSize=wide; vA=here*size*size/(wide*wide)/max(.08,keep*1.1-.05);
      }`,
    fragmentShader: `varying vec3 shade; varying float vA; void main(){ float r=length(gl_PointCoord-.5)*2.; if(r>1.) discard; gl_FragColor=vec4(shade,vA*(1.-smoothstep(.45,1.,r))); }`,
  });
  const strips: T.Points<T.BufferGeometry, T.ShaderMaterial>[] = [];
  let perStrip = 1;

  /* stars, and motes close to the lens */
  const dustGeo = new T.BufferGeometry();
  const dust = new T.Points(dustGeo, new T.ShaderMaterial({
    uniforms: U, ...adds,
    vertexShader: `attribute float seed; uniform float uT,uScale,uCalm,uLevel; uniform vec4 uW; uniform vec3 uTint,uSun; uniform float uEdge; varying vec3 shade;
      void main(){
        vec3 p=position; float s=fract(seed*7.31), star=step(seed,1.);
        float t=uT*(.2+.3*s);
        if(star<.5){ p.x+=.6*sin(p.y+t+s*20.); p.y=mod(p.y+1.+.0125*uT,17.)-1.+.55*sin(t+60.*s); p+=vec3(0.,0.,mod(uT*.25+s*9.,9.)-4.5); }
        vec4 mv=viewMatrix*vec4(p,1.); gl_Position=projectionMatrix*mv;
        float size=(star>.5 ? 1.1+2.2*pow(s,9.) : clamp(22./max(1.,-mv.z),1.4,11.)*(.4+.8*s))*uScale, wide=max(size*1.3,2.8);
        gl_PointSize=wide;
        shade=(star>.5 ? mix(vec3(.7,.8,1.2),vec3(1.1,1.,.95),s)*(.08+1.2*pow(s,7.))*(.75+.25*sin(uT*1.4+s*90.)) : mix(vec3(.7,.75,1.1),uTint,.6)*(.45+.35*sin(t*3.+31.*s))*smoothstep(1.,5.,-mv.z)*.8)*(1.-.7*uCalm)*(1.-smoothstep(uEdge-.004,uEdge,dot(normalize(p-cameraPosition),uSun)))*size*size/(wide*wide)*1.5;
      }`,
    fragmentShader: `varying vec3 shade; void main(){ float d=length(gl_PointCoord-.5)*2.; gl_FragColor=vec4(shade,pow(max(0.,1.-d),1.6)); }`,
  }));
  dust.frustumCulled = false; dust.renderOrder = 3; scene.add(dust);

  /* the eclipse */
  const SPAN = 13;
  const E = {
    ...U, uBroad: { value: maps.broad }, uFine: { value: maps.fine }, uMoon: { value: maps.moon }, uPx: { value: 0.01 }, uDot: { value: 0.01 }, uStretch: { value: 1 }, uBead: { value: 0 }, uGain: { value: 1 }, uWarm: { value: 0 },
    uBeads: { value: Array.from({ length: 24 }, () => new T.Vector4()) },
  };
  const body = new T.Mesh(new T.PlaneGeometry(SPAN, SPAN), new T.ShaderMaterial({
    uniforms: E, transparent: true, depthWrite: false,
    blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor,
    vertexShader: `varying vec2 q; void main(){ q=(uv-.5)*${SPAN}.; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: PAST + `
      varying vec2 q;
      uniform float uT,uLevel,uPx,uDot,uStretch,uBead,uGain,uCalm,uWarm,uTheme; uniform vec4 uW; uniform vec4 uBeads[24];
      uniform vec3 uAccent;
      uniform sampler2D uBroad,uFine,uMoon;
      float near7=0.,foot=0.;
      // Once round the disc is once across a map. Close to a giant disc (Activity) it goes round seven times.
      vec4 round2(sampler2D m,float a,float v){
        vec4 c=near7<1. ? textureGrad(m,vec2(a,v),vec2(foot,0.),vec2(0.,1e-4)) : vec4(0.);
        return near7>0. ? mix(c,textureGrad(m,vec2(a*7.,v),vec2(foot*7.,0.),vec2(0.,1e-4)),near7) : c; }
      void main(){
        float r=length(q); if(r>${(SPAN / 2).toFixed(1)}) discard;
        vec2 m0=q/max(r,1e-4);
        float d0=r-1., d=max(0.,d0)*uStretch, s=uT*.055, K=uStretch;
        float I=uW.x,L=uW.y,Q=uW.z,S=uW.w;
        float a=atan(q.y,q.x);

        near7=smoothstep(1.4,5.,K); foot=uDot/(6.28318*max(r,.2)); float turn=a/6.28318;
        // Field lines: they leave the limb straight and lean as they climb.
        float lean=(round2(uBroad,turn,s*.08).b-.5)*.42*d/(1.2+d)/K, at=turn+lean/6.28318;
        vec4 broad=round2(uBroad,at+s*.004,s*.1);
        float big=broad.r, big2=broad.g;
        float mid=round2(uFine,at-s*.003,(r*.12-s*1.6)*.125).r;
        float fine=round2(uFine,at+mid*.0042,(r*.14-s*2.6)*.125).g;
        vec2 thread=round2(uFine,at+fine*.001+s*.002,(r*.2-s*3.6)*.125).ba;
        float hair=thread.x;
        float fil=(.1+1.02*mid*mid+.1*mid)*(.24+1.*fine*fine)*(.5+.78*hair)*(.72+.56*thread.y);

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
        float px=uDot;
        float ringW=max(1.1*px,(.02*I+.0085*L+.012*Q+.02*S)/pow(K,.65));
        float off=d0-ringW*.6-max(0.,wob)-L*.012*uLevel;
        float ring=exp(-abs(off)/ringW)*(2.4*I+(6.5+6.*uLevel)*L+.75*Q+(2.6+2.6*sayNow)*S)*(.72+.42*fine*mid+.2*L);
        float halo=L*exp(-max(0.,off)*26.)*(.55+1.4*uLevel);
        // Sound arriving: rings of it close on the disc.
        float av=past((1.9-d)*.52), arrive=L*pow(av,3.6)*smoothstep(1.9,.9,d)*exp(-d*1.1)*(.3+.75*fine)*(.6+.4*hair)*smoothstep(.03,.3,d);

        // Original Eclipse changes colour with the voice state, including amber prominences.
        vec3 silver=vec3(1.,.985,1.04), lav=vec3(.62,.6,1.18), ice=vec3(.13,.6,1.5), iceHot=vec3(.72,1.08,1.45);
        vec3 tipI=mix(silver,lav,smoothstep(.1,1.5,d)*.85), tipS=mix(vec3(1.08,1.,.98),vec3(.78,.7,1.22),smoothstep(.05,2.2,d));
        vec3 original=tipI*I+mix(iceHot,ice,smoothstep(0.,.14,d))*L+mix(silver,vec3(.5,.55,1.2),smoothstep(0.,.5,d))*Q+tipS*S;
        // A hot rim and deeper colour in the rays. Strong speech needs more saturation before the film curve.
        vec3 hot=mix(uAccent,vec3(1.),.18)*1.25, rich=uAccent*uAccent;
        vec3 rays=mix(uAccent,rich,.35+.5*S*sayNow)*1.35;
        float spread=I*1.5+L*.14+Q*.5+S*2.2;
        vec3 tint=mix(original,mix(hot,rays,smoothstep(0.,spread,d)),uTheme);
        vec3 rim=mix(silver*(I+Q+S)+iceHot*L,hot,uTheme);
        vec3 col=tint*cor+rim*ring+mix(ice,rays,uTheme)*(halo*2.+arrive*.62);
        // Prominences standing on the limb.
        float prom=smoothstep(.72,.98,round2(uBroad,turn+.13,s*.1+.4).a)*exp(-d*24.)*(.4+fine);
        col+=mix(vec3(2.3,.62,.26),rays*1.7,uTheme)*prom*(.8*I+.7*Q+1.25*S*(1.+sayNow));

        // Thinking: the moon slips a hair off the sun, and the gap runs round the limb.
        float past0=0.;
        if(Q>.001){
          float ang=uBead; vec2 b=vec2(cos(ang),sin(ang));
          float gap=dot(m0,b), behind=mod(ang-a,6.28318)/6.28318;
          float cres=pow(max(0.,.5+.5*gap),14.), trail=pow(1.-behind,5.)*.9+cres;
          float edge=exp(-abs(d0-.006)/(max(px,.009/pow(K,.6))*(1.+1.6*cres)));
          vec3 gleam=mix(vec3(1.05,1.02,1.12),hot,uTheme);
          col+=gleam*edge*trail*7.5*Q;
          col+=mix(mix(vec3(1.5,.55,.2),hot,uTheme),mix(vec3(.7,.75,1.3),rays,uTheme),smoothstep(.02,.22,d))*exp(-d*9.)*trail*.55*Q*(.5+fil);
          vec2 bp=q-b*1.008; float bd=length(bp)*pow(K,.6);
          float ray=dot(bp,b)*pow(K,.6), acr=dot(bp,vec2(-b.y,b.x))*pow(K,.6);
          float gem=26.*exp(-bd*bd*620.)+3.4*exp(-bd*13.)+.34*exp(-bd*3.4);
          gem+=2.6*exp(-abs(acr)*70.)*exp(-abs(ray)*2.6)+2.2*exp(-abs(ray)*70.)*exp(-abs(acr)*3.4);
          col+=mix(mix(vec3(1.35,.8,.5),rays,uTheme),gleam,exp(-bd*7.))*gem*Q*(.9+.1*sin(uT*7.));
          past0=Q*(26.*exp(-bd*bd*620.)+3.*exp(-bd*13.)+.12*exp(-bd*3.));
        }
        col=mix(col,dot(col,vec3(.3,.5,.2))*vec3(1.75,.86,.42),.8*uWarm*(1.-uTheme));
        col*=uGain*smoothstep(${(SPAN / 2).toFixed(1)},3.4,r);

        float cover=1.-smoothstep(-.6*px,.9*px,d0);
        // Earthshine: the dark side is not quite nothing.
        float z=sqrt(max(0.,1.-r*r));
        float face=texture2D(uMoon,q*vec2(.5,-.5)+.5).r;
        vec3 disc=vec3(.0024,.0026,.0044)*(.1+1.5*face*face)*(.3+.7*z)*(1.-.6*uCalm);
        vec3 inside=disc+mix(vec3(1.,.98,1.05),hot,uTheme)*past0*.55*exp(-max(0.,-d0)*6.);
        col=mix(col,inside,cover);

        // Activity: one bead of light on the limb for each thing that happened.
        for(int i=0;i<24;i++){ vec4 B=uBeads[i]; if(B.z<.004) continue;
          vec2 bp=(q-B.xy*(1.+.5*uPx))/uPx; float al=dot(bp,vec2(-B.y,B.x)), ou=dot(bp,B.xy);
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
  const main = target({});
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
  const pFinal = pass({ frame: src(), bloom: src(), rays: src(), px: vec(), power: num(1), glow: num(1), time: num(), reach: num(0.5), disc: { value: new T.Vector4() } }, `
    uniform sampler2D frame,bloom,rays; uniform vec2 px; uniform float power,glow,time,reach; uniform vec4 disc;
    vec3 film(vec3 x){ return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.); }
    void main(){
      vec2 e=st-.5; float vig=1.-1.05*dot(e,e);
      // Glow falls on the air in front of the disc, but only just: the black has to stay black.
      float rr=length((gl_FragCoord.xy-disc.xy)/disc.z), in01=1.-smoothstep(1.-3.5/disc.z,1.-.5/disc.z,rr); float keep=1.-disc.w*in01;
      float fall=.12+.88*exp(-max(0.,rr-1.)*reach);
      // The finer picture, brought down to the screen's pixels. Bright samples count for less, or edges would jag.
      vec4 c4=vec4(0.); float land=0.;
      for(int i=0;i<4;i++){ vec4 t=texture2D(frame,st+(vec2(i&1,i>>1)-.5)*.5*px); float w=1./(1.+max(t.r,max(t.g,t.b))); c4+=vec4(t.rgb*w,w); land+=t.a*.25; }
      vec3 c=c4.rgb/c4.a+(texture2D(bloom,st).rgb*glow+texture2D(rays,st).rgb*power*fall*(1.-.75*land))*keep;
      c=pow(film(c*vig*.92),vec3(.4545))+vec3(.012,.015,.023)*(1.-.6*in01);
      float g=fract(52.9829189*fract(dot(gl_FragCoord.xy+floor(mod(time,60.)*24.)*vec2(5.588,3.17),vec2(.06711056,.00583715))));
      gl_FragColor=vec4(c+(g-.5)*.016,1.);
    }`);
  const run = (p: { material: T.ShaderMaterial }, to: T.WebGLRenderTarget | null) => {
    quad.material = p.material;
    renderer.setRenderTarget(to);
    renderer.render(quad, quadCam);
  };

  let W = 1, H = 1, pw = 1, ph = 1, quality = 0;
  let projectionDirty = true;
  function resize() {
    W = Math.max(1, canvas.clientWidth);
    H = Math.max(1, canvas.clientHeight);
    // The canvas has the screen's own pixels, so nothing stretches it; the picture behind it is finer.
    const cw = Math.max(2, Math.round(W * devicePixelRatio)), ch = Math.max(2, Math.round(H * devicePixelRatio));
    const sharp = Math.min(QUALITY[quality]!.sharp, Math.sqrt(MOST / (cw * ch)));
    pw = Math.max(2, Math.round(cw * sharp));
    ph = Math.max(2, Math.round(ch * sharp));
    renderer.setSize(cw, ch, false);
    main.setSize(pw, ph);
    let w = cw >> 1, h = ch >> 1;
    for (const t of [bright, rayA, rayB]) t.setSize(w, h);
    mips.forEach((t, i) => {
      w = Math.max(2, w >> 1);
      h = Math.max(2, h >> 1);
      t.setSize(w, h);
      ups[i]?.setSize(w, h);
    });
    camera.aspect = W / H;
    projectionDirty = true;
    U.uScale.value = (ph / 1044) * Math.sqrt(H / 900);
  }

  function setQuality(step: number) {
    quality = Math.max(0, Math.min(QUALITY.length - 1, step));
    U.uPoints.value = QUALITY[quality]!.points;
    resize();
  }

  const ndc = new T.Vector3(), forward = new T.Vector3(), look = new T.Euler(0, 0, 0, "YXZ");
  const white = new T.Color(), approval = new T.Color(1, 0.47, 0.22), reflected = new T.Color();

  function draw(f: Frame) {
    const p = f.pose, [i, l, q, s] = f.w;
    U.uT.value = f.t;
    const long = U.uSize.value.x;
    U.uBase.value = (((FAR - f.drift) % long) + long) % long;
    strips.forEach((strip, c) => {
      // This stretch, and how much of it the place it has reached keeps.
      const from = ((((c * long) / strips.length - U.uBase.value) % long) + long) % long, to = from + long / strips.length;
      const near = to > long ? FAR + to - long : FAR + to;
      strip.visible = from + FAR < NEAR || to > long;
      strip.geometry.setDrawRange(c * perStrip, Math.ceil(Math.min(1, kept(Math.min(near, NEAR), U.uPoints.value) * 1.1) * perStrip));
    });
    const row = Math.floor((U.uBase.value / long) * meshRows);
    solidGeo.setDrawRange(row * meshStep, Math.ceil(((NEAR - FAR) / long) * meshRows + 1) * meshStep);
    U.uLevel.value = f.level;
    U.uW.value.set(i, l, q, s);
    let changed = hist.version === 0;
    for (let k = 0; k < LAGS; k++) {
      const v = Math.fround(f.voice(k * LAG_STEP));
      if (histData[k * 4] !== v) {
        histData[k * 4] = v;
        changed = true;
      }
    }
    if (changed) hist.needsUpdate = true;
    if (camera.fov !== p.fov || projectionDirty) {
      camera.fov = p.fov;
      camera.updateProjectionMatrix();
      projectionDirty = false;
    }
    camera.position.set(p.x + f.x * 0.5, p.y + f.y * 0.28, p.z);
    look.set(p.pitch + f.y * 0.006, p.yaw - f.x * 0.011, p.roll);
    camera.quaternion.setFromEuler(look);
    camera.updateMatrixWorld();
    // The disc is placed where the page wants it on the glass, at its own distance in the world.
    const cx = p.cx - f.x * p.r * 0.05 * p.give, cy = p.cy + f.y * p.r * 0.04 * p.give;
    ndc.set((cx / W) * 2 - 1, 1 - (cy / H) * 2, 0.5).unproject(camera).sub(camera.position).normalize();
    U.uSun.value.copy(ndc);
    eclipse.position.copy(camera.position).addScaledVector(ndc, p.dist / ndc.dot(camera.getWorldDirection(forward)));
    eclipse.quaternion.copy(camera.quaternion);
    eclipse.scale.setScalar((p.r * 2 * Math.tan((p.fov * Math.PI) / 360) * p.dist) / H);
    U.uEdge.value = Math.cos(Math.atan((2 * Math.tan((p.fov * Math.PI) / 360) * p.r) / H));
    E.uPx.value = 1 / p.r;
    E.uDot.value = H / (ph * p.r);
    E.uStretch.value = Math.max(0.8, Math.pow(p.r / 104, 0.74));
    E.uBead.value = f.bead;
    const lit = Math.min(1, f.show * 1.6) ** 2; // the light comes up first, then the land
    // Where the disc is small, there are words right beside it: its voice stays closer.
    const near = Math.min(1, 1.6 * p.calm) * s;
    E.uGain.value = lit * p.gain * (0.3 + 0.7 * f.power) * (1 - near * 0.6 * f.level);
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
    // Linear light for the corona and its reflection on the sky, land and voice waves.
    U.uTheme.value = f.theme;
    const accent = U.uAccent.value.setRGB(...f.accent, T.SRGBColorSpace);
    accent.multiplyScalar(1 / Math.max(accent.r, accent.g, accent.b)).lerp(approval, f.warm);
    reflected.copy(accent)
      .lerp(white, 0.36 * i + 0.1 * l + 0.25 * q + 0.12 * s)
      .multiplyScalar(1.16 * i + 1.4 * l + 1.05 * q + 1.3 * s);
    U.uTint.value.lerp(reflected, f.theme);
    U.uPower.value = ((0.95 + 0.08 * Math.sin(f.t * 0.78)) * i + (0.55 + 0.6 * f.level) * l + 0.45 * q + (0.75 + 1.7 * f.level) * s) * (0.25 + 0.75 * f.power) * lit;
    U.uLand.value = p.land * (0.55 + 0.45 * f.power);
    U.uCalm.value = p.calm;
    U.uShow.value = f.show;

    renderer.setRenderTarget(main);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(scene, camera);
    pBright.u.src.value = main.texture;
    pBright.u.texel.value.set(1 / canvas.width, 1 / canvas.height);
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
    F.power.value = p.rays * (0.42 * i + 0.2 * l + 0.42 * q + (0.26 + 0.42 * f.level) * s * (1 - 0.6 * near));
    F.reach.value = (0.52 * Math.max(0.6, p.r / 104)) / (1 + 0.6 * (s - near));
    F.px.value.set(1 / canvas.width, 1 / canvas.height);
    F.disc.value.set(lx * canvas.width, ly * canvas.height, (p.r / H) * canvas.height, 0.97 - 0.45 * q);
    run(pFinal, null);
  }

  /** Once the card has them, the numbers needn't stay in memory too. (Out here, or it would keep `load`'s file alive.) */
  const free = (a: T.BufferAttribute) => a.onUpload(() => (a.array = new Uint8Array(0)));
  let meshRows = 1, meshStep = 6;
  async function load() {
    const got = async (url: string) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return r;
    };
    const picture = async (t: T.Texture, url: string) => {
      t.image = await createImageBitmap(await (await got(url)).blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
      t.needsUpdate = true;
    };
    const [bin] = await Promise.all([
      got(landUrl).then((r) => r.arrayBuffer()),
      picture(maps.broad, broadUrl), picture(maps.fine, fineUrl), picture(maps.sky, skyUrl), picture(maps.moon, moonUrl),
    ]);
    // The layout is written down beside `land` in dev/eclipse-bake.mjs.
    const [n, chunks, cols, rows, stars, motes, across] = new Uint32Array(bin, 0, 8) as unknown as [number, number, number, number, number, number, number];
    const size = new Float32Array(bin, 32, 4);
    let at = 48;
    const take = <A,>(Kind: new (b: ArrayBuffer, at: number, length: number) => A, bytes: number, length: number) => {
      const a = new Kind(bin, at, length);
      at += bytes * length;
      return a;
    };
    U.uSize.value.fromArray(size);
    const place = free(new T.BufferAttribute(take(Uint16Array, 2, n * 4), 4, true)), slope = free(new T.BufferAttribute(take(Int16Array, 2, n * 2), 2, true)), tint = free(new T.BufferAttribute(take(Uint8Array, 1, n * 4), 4, true));
    perStrip = n / chunks;
    pointsMat.defines = { ORDERS: (65535 / perStrip).toFixed(6), SLOPE: "6.", CELL_X: (size[1]! / across).toFixed(5), CELL_Z: ((size[0]! * across) / n).toFixed(5) };
    solid.material.defines = { SLOPE: "6." };
    for (let c = 0; c < chunks; c++) {
      const geo = new T.BufferGeometry(), strip = new T.Points(geo, pointsMat);
      geo.setAttribute("place", place).setAttribute("bend", slope).setAttribute("tint", tint);
      geo.setDrawRange(c * perStrip, perStrip);
      strip.frustumCulled = false;
      strip.renderOrder = 4;
      scene.add(strip);
      strips.push(strip);
    }
    // Most of the mesh again after its end, so that what's in front of the camera is always one run of rows.
    const corner = take(Uint16Array, 2, cols * rows * 2), bend = take(Int16Array, 2, cols * rows * 2), all = Math.ceil(rows * (1.02 + (NEAR - FAR) / size[0]!));
    const again = <A extends Uint16Array | Int16Array>(a: A, out: A) => (out.set(a), out.set(a.subarray(0, out.length - a.length), a.length), out);
    const { spot, index } = await buildTerrain({ cols, rows, all, width: size[1]!, length: size[0]! });
    solidGeo.setAttribute("spot", free(new T.BufferAttribute(spot, 2))).setAttribute("corner", free(new T.BufferAttribute(again(corner, new Uint16Array(cols * all * 2)), 2, true))).setAttribute("bend", free(new T.BufferAttribute(again(bend, new Int16Array(cols * all * 2)), 2, true)));
    solidGeo.setIndex(free(new T.BufferAttribute(index, 1)));
    meshRows = rows;
    meshStep = (cols - 1) * 6;
    const lights = new T.InterleavedBuffer(take(Float32Array, 4, (stars + motes) * 4).slice(), 4);
    dustGeo.setAttribute("position", new T.InterleavedBufferAttribute(lights, 3, 0)).setAttribute("seed", new T.InterleavedBufferAttribute(lights, 1, 3));
  }

  async function ready() {
    await load();
    const flat = new T.Scene();
    for (const p of [pBright, pRay, pDown, pUp, pFinal]) flat.add(new T.Mesh(quad.geometry, p.material));
    return Promise.all([renderer.compileAsync(scene, camera), renderer.compileAsync(flat, quadCam)]);
  }

  function dispose() {
    for (const t of targets) t.dispose();
    for (const o of [sky, solid, dust, body, plug, quad, ...strips] as T.Mesh[]) {
      o.geometry.dispose();
      (o.material as T.Material).dispose();
    }
    for (const p of [pBright, pRay, pDown, pUp, pFinal]) p.material.dispose();
    for (const t of Object.values(maps)) {
      t.dispose();
      (t.image as ImageBitmap | null)?.close?.();
    }
    hist.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
  return { ready, draw, resize, setQuality, dispose };
}
