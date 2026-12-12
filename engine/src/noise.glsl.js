// Shared GLSL snippets.
export const NOISE_GLSL = /* glsl */`
float lab_hash(vec3 p){ p = fract(p*0.3183099+0.1); p *= 17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
float lab_noise(vec3 x){ vec3 i=floor(x); vec3 f=fract(x); f=f*f*(3.0-2.0*f);
  return mix(mix(mix(lab_hash(i+vec3(0,0,0)),lab_hash(i+vec3(1,0,0)),f.x),mix(lab_hash(i+vec3(0,1,0)),lab_hash(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(lab_hash(i+vec3(0,0,1)),lab_hash(i+vec3(1,0,1)),f.x),mix(lab_hash(i+vec3(0,1,1)),lab_hash(i+vec3(1,1,1)),f.x),f.y),f.z); }
float lab_fbm(vec3 p){ float a=0.5, s=0.0; for(int i=0;i<4;i++){ s+=a*lab_noise(p); p*=2.03; a*=0.5; } return s; }
float lab_hash21(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453); }
`;
