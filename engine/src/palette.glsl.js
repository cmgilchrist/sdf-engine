// Real-world colour palette for raymarched (GLSL) assets.
// Every entry is an sRGB hex reference colour (measured/catalogue values, rounded) plus its LINEAR
// equivalent (IEC 61966-2-1 transfer), which is what shaders must use as albedo.
//   import { PALETTE, PALETTE_GLSL } from '../src/palette.glsl.js';
//   PALETTE.DESERT_SAND -> { hex: '#d2b48c', linear: [0.644, 0.456, 0.262] }
//   PALETTE_GLSL        -> "const vec3 PAL_DESERT_SAND = vec3(0.6445, 0.4564, 0.2623);\n..."
// Nothing here is blue-grey by default: neutrals lean warm, steels carry their real (slightly warm) tint.

const SRC = {
  // ---- scenes / environments -------------------------------------------------------------------
  DESERT_SAND: '#d2b48c',      // tan dune sand (classic "tan")
  DESERT_SAND_LIGHT: '#e8d3a8', // sunlit crest / beige highlight
  DESERT_SAND_RED: '#c68b59',   // iron-rich erg sand (Rub' al Khali, Namib)
  DESERT_OCHRE: '#b5853f',      // ochre crust / weathered sandstone
  DUNE_SHADOW: '#8a6a4a',       // sand in shade (albedo of shadowed, coarser lee face)
  MUD_BROWN: '#6b4e31',         // muddy crevice brown
  DARK_UMBER: '#3b2a1c',        // deep cavity / wet sand
  SKY_ZENITH_HOT: '#8fb3d9',    // hot, dust-bleached pale desert zenith
  SKY_HORIZON_HAZE: '#e9d6b4',  // dusty warm horizon haze
  SUN_GOLDEN: '#ffcf96',        // low golden-hour sun tint
  DUST_HAZE: '#c9a77c',         // suspended dust / brownout
  CONCRETE_FLOOR: '#a39d93',    // sealed hangar concrete
  CONCRETE_DARK: '#6f6a62',     // worn / oil-stained concrete
  HANGAR_WALL: '#c8c2b4',       // painted corrugated hangar wall (warm off-white)
  HANGAR_STEEL: '#77736b',      // galvanised structure, aged
  CLAY_WHITE: '#d8d4cc',        // untextured sculpting clay / preview white

  // ---- equipment / furniture -------------------------------------------------------------------
  SAFETY_YELLOW: '#f2c400',     // RAL 1003 signal yellow
  SAFETY_ORANGE: '#e8590c',     // RAL 2009 traffic orange
  SAFETY_RED: '#b0201c',        // RAL 3020 traffic red (fire equipment)
  MACHINE_GREY: '#7d7f7a',      // RAL 7001-ish machine enamel grey (warm)
  MACHINE_GREEN: '#5e7465',     // classic machine-tool green enamel (RAL 6011-ish)
  MACHINE_GREEN_DARK: '#3f5246',// older "Bridgeport" deep green
  MACHINE_CREAM: '#ddd5bf',     // machine-tool cream/ivory enamel
  PAINTED_STEEL_GREY: '#8b8a85',// generic painted steel, RAL 7037 warm
  PAINTED_STEEL_OD: '#4b5320',  // olive drab (FS 34087)
  RUBBER_BLACK: '#1c1b1a',      // tyre / mat rubber
  RUBBER_MAT_GREY: '#3a3836',   // anti-fatigue mat
  WOOD_OAK: '#a8794c',          // finished oak bench top
  WOOD_PINE: '#d1a36b',         // raw pine / plywood
  WOOD_WALNUT: '#5d4030',       // dark walnut
  PLASTIC_BLACK: '#232120',     // ABS black
  PLASTIC_WHITE: '#e6e2d8',     // aged ABS white
  PLASTIC_TAN: '#c9b28a',       // tan ABS / pelican-case desert tan
  KHAKI: '#c3b091',
  OCP_TAN: '#b8a68a',           // pale camouflage tan

  // ---- figures / characters --------------------------------------------------------------------
  SKIN_I: '#f3d2bd',            // Fitzpatrick I-ish (very fair)
  SKIN_II: '#e6b99a',           // fair
  SKIN_III: '#d09a74',          // medium
  SKIN_IV: '#b07850',           // olive / tan
  SKIN_V: '#8a5636',            // brown
  SKIN_VI: '#5a3824',           // deep brown
  HAIR_BLACK: '#1e1813',
  HAIR_DARK_BROWN: '#3b2618',
  HAIR_BROWN: '#6a4a2e',
  HAIR_LIGHT_BROWN: '#8f6a43',
  HAIR_BLONDE: '#c9a46a',
  HAIR_RED: '#8e3b1c',
  HAIR_GREY: '#9a948b',

  // ---- workpieces ------------------------------------------------------------------------------
  ALU_MACHINED: '#c9c7c2',      // freshly machined 6061 (base colour for metal workflows)
  STAINLESS: '#b4b0a8',         // 304 brushed stainless
  MILD_STEEL: '#8e8a83',        // cold-rolled mild steel
  MILD_STEEL_MILLSCALE: '#4a4743',
  CAST_IRON: '#5c5955',         // machined grey iron (as-cast is darker)
  CAST_IRON_RAW: '#3d3a37',
  CAST_ALU: '#a6a39c',          // sand-cast aluminium, matte
  BRONZE: '#b08d57',
  BRASS: '#c9a65b',
  COPPER: '#c07a4e',
  TITANIUM: '#9c968c',          // bead-blasted Ti-6Al-4V (slightly warm)
  ANODIZED_BLACK: '#1f1e1d',

  // ---- sandworm specific -----------------------------------------------------------------------
  WORM_TAN: '#c99a62',          // reference body mid tone
  WORM_BEIGE: '#e3c592',        // sunlit crust highlight
  TOOTH_BONE: '#d9d0bc',        // bone / ivory-grey teeth
  THROAT_DARK: '#1b120c',       // mouth interior

  // ---- industrial / machinery ------------------------------------------------
  CONTAINER_BLUE_GREY: '#3c4856', // RAL 5008/7031-ish grey-blue shipping-container enamel
  CONTAINER_FRAME: '#2f3843',     // darker frame / rail paint
  MACHINE_CHARCOAL: '#2e343c',    // dark machine-tool enamel (graphite blue-grey)
  TREAD_PLATE: '#5a5d60',         // galvanised diamond tread / deck plate
  LINING_PANEL: '#53524e',        // painted interior lining panel (warm mid grey)
};

const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const r4 = (v) => Math.round(v * 10000) / 10000;

export const PALETTE = Object.freeze(Object.fromEntries(Object.entries(SRC).map(([name, hex]) => {
  const n = parseInt(hex.slice(1), 16);
  const lin = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => r4(toLinear(v / 255)));
  return [name, Object.freeze({ hex, linear: Object.freeze(lin) })];
})));

const f = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));
export const PALETTE_GLSL = Object.entries(PALETTE)
  .map(([name, { hex, linear }]) => `const vec3 PAL_${name} = vec3(${linear.map(f).join(', ')}); // ${hex}`)
  .join('\n') + '\n';

export default PALETTE;
