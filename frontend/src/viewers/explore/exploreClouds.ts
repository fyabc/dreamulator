import * as Cesium from 'cesium'
import { Cartesian4, PostProcessStage, TextureMinificationFilter, WebGLConstants, type Scene } from 'cesium'
import surface from '../celestial/surface.glsl?raw'
import clouds from '../celestial/clouds.glsl?raw'
import { shellHeights, type CloudAtlas } from '../celestial/clouds'

const fragmentShader = `
  uniform sampler2D colorTexture;
  uniform sampler2D depthTexture;
  uniform float radiusM;
  uniform float cloudSampleScale;
  uniform vec4 foreground;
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
    if (foreground.w > 0.) {
      float front = shellDistance(-bodyFrame(foreground.xyz), ray, foreground.w - 1.);
      float top = shellDistance(eye, ray, shellHeights.y);
      if (front > 0. && front < top) {
        out_FragColor = src;
        return;
      }
    }
    float hit = depth > 0. && depth < 1. ? length(view.xyz / view.w) / radiusM : -1.;
    out_FragColor = vec4(cloudView(src.rgb, eye, ray, hit, bodyFrame(czm_lightDirectionWC), cloudSampleScale), src.a);
  }
`

// A PostProcessStage turns an Image into a base-level-only texture.
// The renderer exports these GPU objects at runtime but omits their types.
function uploadCloudAtlas(scene: Scene, source: HTMLImageElement) {
  const { Texture, Sampler } = Cesium as unknown as {
    Texture: new (options: { context: unknown; source: HTMLImageElement; sampler: unknown }) => {
      generateMipmap(): void
      destroy(): void
    }
    Sampler: new (options: { wrapS: number; minificationFilter: number }) => unknown
  }
  const texture = new Texture({
    context: (scene as unknown as { context: unknown }).context,
    source,
    sampler: new Sampler({
      wrapS: WebGLConstants.REPEAT,
      minificationFilter: TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
    }),
  })
  texture.generateMipmap()
  return texture
}

export function installClouds(
  scene: Scene, url: string, radiusKm: number, heights: CloudAtlas,
  foreground: () => Cartesian4 | undefined,
  sampleScale: () => number = () => 1,
) {
  const atlas = new Image()
  let stage: PostProcessStage | undefined
  let texture: ReturnType<typeof uploadCloudAtlas> | undefined
  atlas.onload = () => {
    texture = uploadCloudAtlas(scene, atlas)
    stage = new PostProcessStage({
      fragmentShader,
      uniforms: {
        // Callback uniforms stay owned by the caller across stage disable/enable.
        cloudAtlas: () => texture, radiusM: radiusKm * 1000, shellHeights: shellHeights(heights, radiusKm),
        cloudSampleScale: sampleScale,
        foreground: () => foreground() ?? Cartesian4.ZERO,
      },
    })
    scene.postProcessStages.add(stage)
    scene.requestRender()
  }
  atlas.src = url
  return () => {
    atlas.onload = null
    if (stage) scene.postProcessStages.remove(stage)
    texture?.destroy()
  }
}
