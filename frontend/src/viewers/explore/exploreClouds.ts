import { PostProcessStage, type Scene } from 'cesium'
import surface from '../celestial/surface.glsl?raw'
import clouds from '../celestial/clouds.glsl?raw'
import { shellHeights, type CloudAtlas } from '../celestial/clouds'

const fragmentShader = `
  uniform sampler2D colorTexture;
  uniform sampler2D depthTexture;
  uniform float radiusM;
  in vec2 v_textureCoordinates;
  ${surface}
  ${clouds}
  vec3 bodyFrame(vec3 v) { return vec3(v.x, v.z, -v.y); }
  void main() {
    vec2 uv = v_textureCoordinates;
    vec4 src = texture(colorTexture, uv);
    float depth = czm_unpackDepth(texture(depthTexture, uv));
    vec4 view = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
    vec3 ray = bodyFrame(czm_inverseViewRotation * normalize(view.xyz));
    vec3 eye = bodyFrame(czm_viewerPositionWC) / radiusM;
    float hit = depth > 0. && depth < 1. ? length(view.xyz / view.w) / radiusM : -1.;
    out_FragColor = vec4(cloudView(src.rgb, eye, ray, hit, bodyFrame(czm_lightDirectionWC)), src.a);
  }
`

export function installClouds(scene: Scene, url: string, radiusKm: number, heights: CloudAtlas) {
  const atlas = new Image()
  let stage: PostProcessStage | undefined
  atlas.onload = () => {
    stage = new PostProcessStage({
      fragmentShader,
      uniforms: { cloudAtlas: atlas, radiusM: radiusKm * 1000, shellHeights: shellHeights(heights, radiusKm) },
    })
    scene.postProcessStages.add(stage)
    scene.requestRender()
  }
  atlas.src = url
  return () => {
    atlas.onload = null
    if (stage) scene.postProcessStages.remove(stage)
  }
}
