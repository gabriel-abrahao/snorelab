/** Hash routes: #/library, #/night/<id>?t=<unixMs>, #/silence/<id>, #/train, #/screening/<id>, #/trends, #/sync */
export interface ViewProps { nightId?: string; timeMs?: number }
export function go(path: string): void { location.hash = '#/' + path }
