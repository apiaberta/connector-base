/**
 * Place of execution (`local`) is free text from Portal BASE, typically
 * "Portugal, Lisboa, Oeiras" or "Portugal, Região Autónoma dos Açores, Ponta Delgada".
 * Multiple places are joined with newlines. District/municipality are the
 * second and third comma-separated parts of the first place.
 */

export const DISTRICT_ALIASES = {
    'região autónoma dos açores': 'Açores',
    'regiao autonoma dos acores': 'Açores',
    'açores': 'Açores',
    'acores': 'Açores',
    'região autónoma da madeira': 'Madeira',
    'regiao autonoma da madeira': 'Madeira',
    'madeira': 'Madeira',
}

export function foldPlace(value) {
    return String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase()
}

export function canonicalDistrict(name) {
    const raw = String(name ?? '').trim()
    if (!raw) return null
    return DISTRICT_ALIASES[foldPlace(raw)] || raw
}

export function firstPlaceLine(local) {
    const text = String(local ?? '').trim()
    if (!text) return ''
    return text.split(/\r?\n/)[0].trim()
}

export function parsePlace(local) {
    const line = firstPlaceLine(local)
    if (!line) {
        return { country: null, district: null, municipality: null, raw: '' }
    }
    const parts = line.split(',').map(part => part.trim()).filter(Boolean)
    const country = parts[0] || null
    const district = canonicalDistrict(parts[1] || null)
    const municipality = parts[2] || null
    return { country, district, municipality, raw: line }
}

export function placeFieldsFromLocal(local) {
    const parsed = parsePlace(local)
    return {
        district: parsed.district,
        municipality: parsed.municipality,
    }
}

export function districtMatchValues(district) {
    const canonical = canonicalDistrict(district)
    if (!canonical) return []
    const values = new Set([canonical, String(district).trim()])
    if (canonical === 'Açores') {
        values.add('Região Autónoma dos Açores')
        values.add('Açores')
    }
    if (canonical === 'Madeira') {
        values.add('Região Autónoma da Madeira')
        values.add('Madeira')
    }
    return [...values].filter(Boolean)
}
