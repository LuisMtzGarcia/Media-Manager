import * as T from "three";
import type { Rig } from "../motion/core";
const vert = `
varying vec3 site;
varying vec4 clipPos;
void main(){
  vec4 world=modelMatrix*vec4(position,1.);
  site=world.xyz;
  clipPos=projectionMatrix*viewMatrix*world;
  gl_Position=clipPos;
}
`;
const shimmer = `
varying vec3 site;
varying vec4 clipPos;
uniform sampler2D reflected;
uniform float time;
uniform float taxiX;
float rand(vec2 p){
 vec3 v=fract(vec3(p.xyx)*vec3(.1031,.11369,.13787));
 v+=dot(v,v.yzx+19.19);
 return fract((v.x+v.y)*v.z);
}
float pool(vec2 v){
 vec2 c=floor(v),f=fract(v);f=f*f*(3.-2.*f);
 return mix(mix(rand(c),rand(c+vec2(1,0)),f.x),mix(rand(c+vec2(0,1)),rand(c+1.),f.x),f.y);
}
`;
const road =
  shimmer +
  `
void main(){
 vec2 uv=clipPos.xy/clipPos.w*.5+.5;
 vec2 p=site.xz;
 float n=pool(p*vec2(5.,46.)+time*.4);
 float grain=rand(floor(p*104.));
 vec2 ripple=vec2(.009*(grain-.5),.077*(n-.5)+.014*(grain-.5));
 vec3 glow=texture2D(reflected,vec2(uv.x,1.-uv.y)+ripple,1.5).rgb;
 float wet=.1+.4*pool(p*vec2(1.2,3.6))+.1*n;
 vec3 col=vec3(.008,.013,.036)+glow*wet;
 float lane=site.x-taxiX;
 col+=vec3(.6,.24,.035)*exp(-abs(lane+2.)*2.-abs(site.z-10.)*.56)*n;
 col+=vec3(.5,.01,.004)*exp(-abs(lane-2.)*3.-abs(site.z-10.5)*.8)*n;
 gl_FragColor=vec4(col,1.);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
}
`;
const windowPane =
  shimmer +
  `
float flare(vec3 p,vec3 ray,float spread){
 vec3 d=normalize(p-cameraPosition);
 float ds=length(ray-d);
 return exp(-ds/spread)*.75+.23/(1.+ds*ds*1950.);
}
float bead(vec2 p, float move){
 vec2 id=floor(p);
 float r=rand(id);
 vec2 f=fract(p)-.5;
 f.x+=.63*(r-.5);
 f.y+=.68*(rand(id+35.7)-.5);
 vec2 q=f*vec2(1.,.64);
 float len=length(q);
 float rad=.041+.049*r;
 float edge=1.-smoothstep(rad*.69,rad+.013,len);
 return edge*step(.69,r)*(.28+.72*clamp(.55-q.y*7.,.0,1.))+
  move*.06*step(.85,r)*step(0.,q.y)*(1.-smoothstep(.007,.028,abs(f.x)))*(1.-smoothstep(.06,.3,q.y));
}
void main(){
 vec2 uv=clipPos.xy/clipPos.w*.5+.5;
 vec2 p=site.xy;
 vec3 ray=normalize(site-cameraPosition);
 float angle=1.-abs(ray.z);
 float mist=pool(p*vec2(28.,4.))*.016+.034*pool(p*5.);
 float drips=bead(p*vec2(23.,15.),0.);
 drips+=bead(p*vec2(10.,2.3)+vec2(0.,time*.51),1.);
 float distanceFade=1.-smoothstep(3.,8.,length(cameraPosition-site));
 float sparkle=drips*distanceFade;
 vec3 reflectedColor=texture2D(reflected,vec2(1.-uv.x,uv.y)+vec2(.002*mist,.008*sparkle)).rgb;
 vec3 glare=vec3(0.);
 for(int i=-1;i<=1;i++){
   glare+=flare(vec3(3.9+7.9*float(i),2.96,8.32),ray,.058)*vec3(1.,.56,.16);
 }
 glare+=flare(vec3(taxiX-2.19,.43,11.02),ray,.045)*vec3(1.,.63,.23);
 glare+=flare(vec3(taxiX+2.2,.43,11.02),ray,.041)*vec3(.99,.06,.024);
 float strength=.097+.42*pow(angle,3.)+mist;
 float haze=.04*pow(1.-smoothstep(.36,.85,site.y),2.);
 vec3 surface=reflectedColor*1.09+vec3(.009,.026,.057)+vec3(.05,.095,.19)*sparkle;
 surface+=glare*2.45;
 float alpha=clamp(strength+sparkle*.41+haze+.5*length(glare),0.,.78);
 gl_FragColor=vec4(surface,alpha);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
}
`;

function mirror(texture: T.Texture, glazing: boolean) {
  return new T.ShaderMaterial({
    vertexShader: vert,
    fragmentShader: glazing ? windowPane : road,
    uniforms: { reflected: { value: texture }, time: { value: 0 }, taxiX: { value: 0 } },
    transparent: glazing,
    depthWrite: !glazing,
    side: T.FrontSide,
  });
}

const exterior = /^(Arcade|Curb|Row|Towers[012]|Parked|Passing)_/;
export function street(
  scene: T.Scene,
  world: T.Group,
  camera: T.PerspectiveCamera,
  renderer: T.WebGLRenderer,
  rig: Rig,
) {
  const reflected = new T.WebGLRenderTarget(480, 288);
  const puddles = new T.WebGLRenderTarget(384, 224, {
    generateMipmaps: true,
    minFilter: T.LinearMipMapLinearFilter,
  });
  const glass = mirror(reflected.texture, true),
    asphalt = mirror(puddles.texture, false);
  const taxi: T.Object3D[] = [];
  const pass = new T.PerspectiveCamera();
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  camera.layers.enable(1);
  camera.layers.enable(2);
  scene.traverse((o) => {
    if (o instanceof T.Light) o.layers.enable(1);
  });
  const cache = new Map<string, T.MeshStandardMaterial>();
  world.traverse((ob) => {
    if (!(ob instanceof T.Mesh)) return;
    const source = ob.material as T.MeshStandardMaterial;
    if (source.name === "Window" || source.name === "RainRoad") {
      ob.material = source.name === "Window" ? glass : asphalt;
      ob.layers.set(2);
      return;
    }
    if (ob.name === "Shopfront_StreetInk") {
      const mat = source.clone();
      mat.emissiveMap = mat.map;
      mat.emissive.set(0xffffff);
      mat.emissiveIntensity = 1.7;
      ob.material = mat;
    }
    if (!exterior.test(ob.name)) return;
    ob.layers.set(1);
    if (ob.name.startsWith("Passing_")) taxi.push(ob);
    const key = source.name;
    if (!cache.has(key)) {
      const m = source.clone();
      m.onBeforeCompile = () => {};
      if (key === "StreetInk") {
        m.emissiveMap = m.map;
        m.emissive.set(0xffffff);
        m.emissiveIntensity = 1.24;
      } else if (!m.emissive.getHex()) {
        m.color.multiply(new T.Color(0.31, 0.39, 0.57));
      } else {
        m.color.multiplyScalar(0.35);
        m.emissiveIntensity *= 0.9;
      }
      cache.set(key, m);
    }
    ob.material = cache.get(key);
  });
  if (!taxi.length) throw Error("Street model is incomplete");
  let elapsed = 0,
    last = -1,
    previous = "",
    moving = true,
    car = 16;
  const advance = (dt: number) => {
    elapsed += Math.min(0.125, dt);
    // Commit motion only at a limited rate when the windows are in view.
    // Both ends of the loop lie beyond the street and the audible tire range.
    const changed = moving !== !reduced.matches;
    moving = !reduced.matches;
    car = moving ? 48 - ((elapsed + 6.1) % 17) * 6.6 : 48;
    if (changed) return true;
    if (!moving || Math.cos(rig.yaw) > 0.76 || elapsed - last < 1 / 24) return false;
    last = elapsed;
    return true;
  };
  function capture() {
    if (Math.cos(rig.yaw) > 0.76) return;
    for (const part of taxi) part.position.x = car - 16;
    for (const surface of [glass, asphalt]) {
      surface.uniforms.time.value = moving ? elapsed : 0;
      surface.uniforms.taxiX.value = car;
    }
    const pose = [
      camera.position.x,
      camera.position.z,
      rig.pitch,
      rig.yaw,
      camera.aspect,
      camera.fov,
    ].join("|");
    const saved = renderer.getRenderTarget();
    pass.projectionMatrix.copy(camera.projectionMatrix);
    pass.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    if (previous !== pose) {
      pass.position.copy(camera.position);
      pass.position.z = 12.024 - camera.position.z;
      pass.rotation.set(rig.pitch, Math.PI - rig.yaw, 0, "YXZ");
      pass.layers.set(0);
      renderer.setRenderTarget(reflected);
      renderer.render(scene, pass);
      previous = pose;
    }
    pass.position.copy(camera.position);
    pass.position.y = -0.302 - camera.position.y;
    pass.rotation.set(-rig.pitch, rig.yaw, 0, "YXZ");
    pass.layers.set(1);
    renderer.setRenderTarget(puddles);
    renderer.render(scene, pass);
    renderer.setRenderTarget(saved);
  }
  return {
    advance,
    capture,
    invalidateReflection() {
      previous = "";
    },
    get car() {
      return car;
    },
  };
}
