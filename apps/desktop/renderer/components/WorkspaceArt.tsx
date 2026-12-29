const paths = {
  expand: 'M14 4h6v6M20 4l-6 6M4 14v6h6M4 20l6-6',
  arrowLeft: 'M20 12H4m7-7-7 7 7 7',
  chevron: 'm9 6 6 6-6 6',
  close: 'M6 6l12 12M6 18 18 6',
  layers: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  copy: 'M9 9h12v12H9ZM5 15H3V3h12v2',
  plugins: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM17.5 14v7M14 17.5h7',
  automation: 'M12 3a9 9 0 1 0 9 9M12 7v5l3.5 2M19 2v6m-3-3h6',
  explore: 'M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15ZM16 16l5 5M8 10.5h5m-2.5-2.5v5',
  build: 'M7 6l-6 6 6 6M17 6l6 6-6 6M14 3l-4 18',
  review: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6Zm0 0v6h6M8 14l3 3 5-6',
  fix: 'M21 5.5l-4.5 4.4-2.4-.6-.6-2.4 4.4-4.4A6 6 0 0 0 10 10L3 17a2.8 2.8 0 0 0 4 4l7-7a6 6 0 0 0 7-8.5Z',
  folder: 'M3 5a1 1 0 0 1 1-1h5l2.5 3H20a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  search: 'M10 17a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm5-2 6 6',
  edit: 'M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1ZM14 6l4 4',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2',
  plus: 'M5 12h14M12 5v14',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  refresh: 'M21 4v6h-6M3 20v-6h6M21 10a9.2 9.2 0 0 0-17-2M3 14a9.2 9.2 0 0 0 17 2',
  restart: 'M12 2v10M7 5a9 9 0 1 0 10 0',
  settings: 'M5 5h14M5 12h14M5 19h14M9 3v4m6 3v4m-6 3v4',
  send: 'M12 20V4M5 11l7-7 7 7',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0',
}
export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

export function FlightMark({ small = false }: { small?: boolean }) {
  return <svg className={small ? 'brand-plane' : 'welcome-plane'} aria-hidden="true" viewBox={small ? '0 0 88 88' : '-148 -18 384 132'} fill="none">
    {!small && <g stroke="currentColor" strokeLinecap="round">
      <path d="M-127 78C-64 98-37 44-66 43S-61 110 22 62" strokeDasharray="4 5" opacity=".48" strokeWidth="1.6"/>
      <path d="M126 27h12m-6-6v12M-21 15h8m-4-4v8M101 78h6m-3-3v6" opacity=".7" strokeWidth="2"/>
      <circle cx="-95" cy="26" r="2.8" opacity=".4"/><circle cx="166" cy="64" r="2.2" opacity=".4"/>
    </g>}
    <path fill="currentColor" d="M4 35 84 5 61 81 37 58 24 70 25 46Z"/>
    <path fill="white" opacity=".38" d="M4 35 84 5 25 46Z"/>
    <path fill="black" opacity=".28" d="M25 46 84 5 37 58 24 70Z"/>
    <path fill="white" opacity=".78" d="M25 46 84 5 32 52 24 70Z"/>
    <path fill="white" opacity=".14" d="M32 52 84 5 61 81Z"/>
  </svg>
}
