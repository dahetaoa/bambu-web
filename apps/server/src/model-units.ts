/** STL and OBJ coordinates have no intrinsic length unit. */
export const MODEL_UNITS = [
  { id: "mm", label: "毫米 (mm)", mmPerUnit: 1 },
  { id: "cm", label: "厘米 (cm)", mmPerUnit: 10 },
  { id: "m", label: "米 (m)", mmPerUnit: 1000 },
  { id: "in", label: "英寸 (in)", mmPerUnit: 25.4 },
  { id: "ft", label: "英尺 (ft)", mmPerUnit: 304.8 },
  { id: "um", label: "微米 (μm)", mmPerUnit: 0.001 },
] as const;

export function modelUnit(ext: string, meta: Record<string, unknown> | null) {
  if (![".stl", ".obj"].includes(ext.toLowerCase())) return null;
  return MODEL_UNITS.find((u) => u.id === meta?.importUnit) ?? MODEL_UNITS[0];
}
