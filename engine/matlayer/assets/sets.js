// Texture-set table (ES-module mirror of manifest.json, plus the shading defaults the layer uses).
//   sizeMeters  physical size of one tile (the default `tile` of M.pbr)
//   metal       default metalness (the packed arrays keep roughness and AO; metalness is one value per set)
export const SETS = {
  cast_iron: { name: 'Metal Plate 02', sizeMeters: 2.0, metal: 0.9 },
  painted_metal: { name: 'Blue Metal Plate', sizeMeters: 2.5, metal: 0.0 },
  corrugated_steel: { name: 'Corrugated Iron 02', sizeMeters: 2.7, metal: 1.0 },
  concrete: { name: 'Concrete Floor Worn 001', sizeMeters: 3.0, metal: 0.0 },
  sand: { name: 'Dense Sand', sizeMeters: 1.8, metal: 0.0 },
  rubber: { name: 'Rubber Tiles', sizeMeters: 2.0, metal: 0.0 },
};
