// SAT catalog entries offered in the fiscal data form (the names are the official Spanish ones in both languages).
// Not exhaustive: validation only checks the SHAPE of the key (3 digits / letters + 2 digits), so a key that is not
// listed here but was saved earlier is still shown and kept.
export const TAX_REGIMES: readonly (readonly [string, string])[] = [
  ["601", "General de Ley Personas Morales"],
  ["603", "Personas Morales con Fines no Lucrativos"],
  ["605", "Sueldos y Salarios e Ingresos Asimilados a Salarios"],
  ["606", "Arrendamiento"],
  ["612", "Personas Físicas con Actividades Empresariales y Profesionales"],
  ["616", "Sin obligaciones fiscales"],
  ["621", "Incorporación Fiscal"],
  ["625", "Actividades Empresariales con ingresos a través de Plataformas Tecnológicas"],
  ["626", "Régimen Simplificado de Confianza"],
];

export const CFDI_USES: readonly (readonly [string, string])[] = [
  ["G01", "Adquisición de mercancías"],
  ["G03", "Gastos en general"],
  ["P01", "Por definir"],
  ["S01", "Sin efectos fiscales"],
];

/** The listed options plus the saved value when it is not one of them (so editing never silently changes it). */
export function withCurrent(options: readonly (readonly [string, string])[], current: string): readonly (readonly [string, string])[] {
  return !current || options.some(([k]) => k === current) ? options : [...options, [current, current]];
}
