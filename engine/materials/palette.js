// Colour palettes: sRGB hex reference colours (measured / catalogue values, rounded) and their LINEAR equivalents (IEC
// 61966-2-1 transfer), which is what shaders must use as albedo. Generic entries only; scene-specific colours belong to
// the scene (definePalette({ NAME: '#rrggbb', ... }) in the example, optionally spread over PALETTE).
//   import { PALETTE, definePalette, paletteGlsl, srgbToLinear } from '../materials/palette.js';
//   PALETTE.DESERT_SAND -> { hex: '#d2b48c', linear: [0.6445, 0.4564, 0.2623] }
//   paletteGlsl(PALETTE) -> "const vec3 PAL_DESERT_SAND = vec3(0.6445, 0.4564, 0.2623); // #d2b48c\n..."
// Neutrals lean warm, steels carry their real (slightly warm) tint.

export const BASE_COLORS = Object.freeze({
  // ---- environments
  DESERT_SAND: '#d2b48c',       // tan dune sand
  DESERT_SAND_LIGHT: '#e8d3a8', // sunlit crest / beige highlight
  DESERT_SAND_RED: '#c68b59',   // iron-rich erg sand
  DESERT_OCHRE: '#b5853f',      // ochre crust / weathered sandstone
  DUNE_SHADOW: '#8a6a4a',       // sand in shade
  MUD_BROWN: '#6b4e31',         // muddy crevice brown
  DARK_UMBER: '#3b2a1c',        // deep cavity / wet sand
  SKY_ZENITH_HOT: '#8fb3d9',    // dust-bleached pale desert zenith
  SKY_HORIZON_HAZE: '#e9d6b4',  // dusty warm horizon haze
  SUN_GOLDEN: '#ffcf96',        // low golden-hour sun tint
  DUST_HAZE: '#c9a77c',         // suspended dust
  CONCRETE_FLOOR: '#a39d93',    // sealed concrete
  CONCRETE_DARK: '#6f6a62',     // worn / oil-stained concrete
  HANGAR_WALL: '#c8c2b4',       // painted corrugated wall (warm off-white)
  HANGAR_STEEL: '#77736b',      // galvanised structure, aged
  CLAY_WHITE: '#d8d4cc',        // untextured sculpting clay / preview white
  // ---- equipment / furniture
  SAFETY_YELLOW: '#f2c400',     // RAL 1003 signal yellow
  SAFETY_ORANGE: '#e8590c',     // RAL 2009 traffic orange
  SAFETY_RED: '#b0201c',        // RAL 3020 traffic red
  MACHINE_GREY: '#7d7f7a',      // warm machine enamel grey
  MACHINE_GREEN: '#5e7465',     // machine-tool green enamel
  MACHINE_GREEN_DARK: '#3f5246',// older deep machine green
  MACHINE_CREAM: '#ddd5bf',     // machine cream / ivory enamel
  PAINTED_STEEL_GREY: '#8b8a85',// painted steel, warm grey
  PAINTED_STEEL_OD: '#4b5320',  // olive drab
  RUBBER_BLACK: '#1c1b1a',
  RUBBER_MAT_GREY: '#3a3836',
  WOOD_OAK: '#a8794c',
  WOOD_PINE: '#d1a36b',
  WOOD_WALNUT: '#5d4030',
  PLASTIC_BLACK: '#232120',
  PLASTIC_WHITE: '#e6e2d8',
  PLASTIC_TAN: '#c9b28a',
  // ---- characters / fabrics
  SKIN_I: '#f3d2bd', SKIN_II: '#e6b99a', SKIN_III: '#d09a74', SKIN_IV: '#b07850', SKIN_V: '#8a5636', SKIN_VI: '#5a3824',
  HAIR_BLACK: '#1e1813', HAIR_DARK_BROWN: '#3b2618', HAIR_BROWN: '#6a4a2e', HAIR_LIGHT_BROWN: '#8f6a43',
  HAIR_BLONDE: '#c9a46a', HAIR_RED: '#8e3b1c', HAIR_GREY: '#9a948b',
  COYOTE_BROWN: '#81613c',
  KHAKI: '#c3b091',
  PALE_TAN: '#b8a68a', MOSS_GREEN: '#6f6b4c', EARTH_BROWN: '#7b5f45',
  NAVY_UNIFORM: '#232a3d',
  BOOT_BLACK: '#1a1716', BOOT_TAN: '#b08f63',
  WEBBING_COYOTE: '#7a5d3b', WEBBING_OD: '#4f5136',
  // ---- metals / workpieces
  ALU_MACHINED: '#c9c7c2',      // freshly machined aluminium
  STAINLESS: '#b4b0a8',         // brushed stainless
  MILD_STEEL: '#8e8a83',
  MILD_STEEL_MILLSCALE: '#4a4743',
  CAST_IRON: '#5c5955',
  CAST_IRON_RAW: '#3d3a37',
  CAST_ALU: '#a6a39c',
  BRONZE: '#b08d57',
  BRASS: '#c9a65b',
  COPPER: '#c07a4e',
  TITANIUM: '#9c968c',
  ANODIZED_BLACK: '#1f1e1d',
  TREAD_PLATE: '#5a5d60',
  LINING_PANEL: '#53524e',
});

export const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const r4 = (v) => Math.round(v * 10000) / 10000;
// '#rrggbb' -> [r, g, b] in 0..1 (sRGB, not linearised)
export function hexToSrgb(hex) { const n = parseInt(String(hex).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255); }

// { NAME: '#rrggbb' } -> frozen { NAME: { hex, linear: [r, g, b] } }
export function definePalette(colors) {
  return Object.freeze(Object.fromEntries(Object.entries(colors).map(([name, hex]) =>
    [name, Object.freeze({ hex, linear: Object.freeze(hexToSrgb(hex).map((v) => r4(srgbToLinear(v)))) })])));
}

const f = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));
// GLSL constants `const vec3 <prefix><NAME> = vec3(linear);` for a palette
export function paletteGlsl(palette, prefix = 'PAL_') {
  return Object.entries(palette).map(([name, { hex, linear }]) => `const vec3 ${prefix}${name} = vec3(${linear.map(f).join(', ')}); // ${hex}`).join('\n') + '\n';
}

export const PALETTE = definePalette(BASE_COLORS);
export const PALETTE_GLSL = paletteGlsl(PALETTE);
export default PALETTE;
