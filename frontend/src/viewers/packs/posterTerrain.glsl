// Display-referred colours. Height channels encode metres, independent of exaggeration.
uniform sampler2D field;
uniform vec2 bounds, extent, pixel;
uniform float vertical;
varying vec2 coord;
varying float skirt;
float metres(vec4 f) {
  return bounds.x + bounds.y * dot(f.rg, vec2(65280.,255.) / 65535.);
}
float surface(vec4 f) {
  return metres(f) * (1. - smoothstep(.42, .58, f.a)) * vertical;
}

#ifdef VERTEX
uniform vec3 rightAxis, upAxis, frontAxis;
uniform vec2 centre, grid;
uniform float floorKm, scale, depth;
void main() {
  vec2 p = (vec2(uv.x, 1.-uv.y)*(grid+2.)-1.) / grid;
  coord = clamp(p, 0., 1.);
  skirt = step(.5, length((coord - p)*grid));
  float z = mix(surface(texture2D(field, coord)), floorKm, skirt);
  vec3 pos = vec3((coord-.5)*extent*vec2(1.,-1.), z);
  vec2 screen = centre + scale * vec2(dot(pos,rightAxis), -dot(pos,upAxis));
  gl_Position = vec4(screen/vec2(960.,-540.)+vec2(-1.,1.), -dot(pos,frontAxis)/depth, 1.);
}
#else
uniform vec2 sun;
uniform bool printMode;
uniform sampler2D survey;
uniform float low, high;
float hash(vec2 st) {
  vec3 q = fract(vec3(st.xyx)*vec3(.1031,.1030,.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x+q.y)*q.z);
}
float noise(vec2 st) {
  vec2 b=floor(st), f=fract(st);
  f=f*f*(3.-2.*f);
  return mix(mix(hash(b),hash(b+vec2(1,0)),f.x),mix(hash(b+vec2(0,1)),hash(b+1.),f.x),f.y);
}
float h(vec2 uv) {return surface(texture2D(field,uv));}
void main() {
  vec4 f=texture2D(field,coord);
  if(f.b > .75) discard;
  f.b = min(1., f.b*2.);
  float z=surface(f);
  float grain=hash(gl_FragCoord.xy);
  if(skirt>.001) {
    vec3 base=mix(vec3(.19,.167,.12),vec3(.028,.108,.142),f.a);
    if(printMode) base=mix(vec3(.54,.45,.32),vec3(.15,.33,.42),f.a);
    float band=sin(50.*skirt+3.*noise(coord*30.))*.035;
    gl_FragColor=vec4(base*(1.-.8*skirt+band+.11*grain),1.);
    return;
  }
  vec2 stepKm=extent*pixel;
  vec2 ex=vec2(pixel.x,0.), ey=vec2(0.,pixel.y);
  float l=h(coord-ex),r=h(coord+ex),n=h(coord-ey),s=h(coord+ey);
  vec3 normal=normalize(vec3((l-r)/stepKm.x,(s-n)/stepKm.y,2.));
  float shade=0.;
  float stepSize=max(stepKm.x,stepKm.y);
  vec2 delta=sun*vec2(1.,-1.)/extent;
  for(int i=1;i<=19;i++) {
    float d=stepSize*(.65+float(i)*float(i)*.37);
    vec2 uv2=coord+d*delta;
    if(any(lessThan(uv2,vec2(0.)))||any(greaterThan(uv2,vec2(1.)))) break;
    shade=max(shade,(h(uv2)-z)/d);
  }
  float light=1.-.79*smoothstep(.32,.58,shade);
  float incidence=max(0.,dot(normal,normalize(vec3(sun,.44))));
  float elevation=metres(f);
  float q=clamp((elevation-low)/max(100.,high-low),0.,1.);
  vec3 meadow=mix(vec3(.204,.337,.235),vec3(.50,.535,.268),smoothstep(.02,.49,q));
  vec3 rock=mix(vec3(.55,.422,.265),vec3(.85,.77,.621),smoothstep(.68,1.,q));
  vec3 albedo=mix(meadow,rock,smoothstep(.33,.83,q+.17*(1.-normal.z)));
  float occlusion=clamp((l+r+n+s-4.*z)/stepSize,0.,1.);
  vec3 col=albedo*(vec3(.28,.37,.446)*(.52+.48*normal.z)+vec3(1.30,1.13,.82)*light*incidence);
  col*=1.-.36*occlusion;
  float wet=max(f.a,f.b);
  if(wet>.02) {
    float shelf=exp(-max(0.,-elevation)/185.);
    vec3 water=mix(vec3(.025,.141,.216),vec3(.086,.421,.48),shelf);
    vec2 st=coord*vec2(300.,920.);
    float wave=noise(st+noise(st*.13)*3.)*.55+noise(st*2.2)*.25+noise(st*.33)*.20;
    water+=vec3(.25,.54,.61)*(wave-.5)*.28;
    water+=vec3(.44,.73,.77)*smoothstep(.78,.98,wave)*.38;
    water=mix(water,vec3(.32,.68,.69),.74*f.b);
    col=mix(col,water*(.61+.39*light),smoothstep(.09,.80,wet));
  }
  if(printMode) {
    // Carto supplies the unshaded tint and its actual linework. Lighting is
    // applied only here, so the survey sheet hillshade is never doubled.
    vec3 ink=texture2D(survey,coord).rgb;
    float luminance=.49+.68*incidence*light+.11*normal.z-.17*occlusion;
    col=ink*mix(luminance,1.,smoothstep(.04,.55,wet));
  }
  float haze=pow(smoothstep(.4,1.,gl_FragCoord.y/1080.),2.);
  col=mix(col,vec3(.51,.667,.70),haze*.18);
  gl_FragColor=vec4(col+(grain-.5)*.023,1.);
}
#endif
