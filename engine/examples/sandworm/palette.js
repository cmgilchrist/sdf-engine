// Sandworm example palette: the engine's generic reference colours plus the four sandworm-only tones.
import { BASE_COLORS, definePalette, paletteGlsl } from '../../materials/index.js';
export const PALETTE = definePalette({
  ...BASE_COLORS,
  WORM_TAN: '#c99a62',    // body mid tone
  WORM_BEIGE: '#e3c592',  // sunlit crust highlight
  TOOTH_BONE: '#d9d0bc',  // bone / ivory-grey teeth
  THROAT_DARK: '#1b120c', // mouth interior
});
export const PALETTE_GLSL = paletteGlsl(PALETTE);
export default PALETTE;
