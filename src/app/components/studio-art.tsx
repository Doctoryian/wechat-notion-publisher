/** Original, self-contained artwork. Decorative only: never part of article HTML. */
export function NotebookMark() {
  return (
    <svg className="studio-brand-mark" viewBox="0 0 36 36" aria-hidden="true" fill="none">
      <rect width="36" height="36" rx="11" fill="#08765e" />
      <path d="M0 20Q10 3 36 6V0H0Z" fill="#25b494" opacity=".45" />
      <g stroke="#fff" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9">
        <path d="M17.5 8H10a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6" />
        <path d="M6 13h4m-4 5h4m-4 5h4m3 0h6" stroke="#bcf8e5" />
        <path d="m15 18 1-4 8-8a2.8 2.8 0 0 1 4 4l-8 8-5 1Zm8-11 4 4" />
      </g>
    </svg>
  );
}

export function WritingLandscape() {
  return (
    <svg className="creator-landscape" viewBox="0 0 350 220" aria-hidden="true" fill="none">
      <defs>
        <linearGradient id="studio-hill" x1="0" y1="0" x2=".8" y2="1">
          <stop stopColor="#7cbdac" /><stop offset="1" stopColor="#2b8879" />
        </linearGradient>
        <linearGradient id="studio-pen">
          <stop stopColor="#123f40" /><stop offset=".56" stopColor="#1b665d" /><stop offset="1" stopColor="#103939" />
        </linearGradient>
      </defs>
      <circle cx="197" cy="109" r="95" fill="#fbffef" opacity=".66" />
      <path d="M8 184C70 184 74 76 147 102S286 32 348 49" stroke="#559e8c" strokeDasharray="2 6" strokeLinecap="round" />
      <path d="M26 220q72-57 123-28c71 39 131-35 201-82v110" fill="#afdece" />
      <path d="M20 220c99-54 166 49 330-79v79" fill="url(#studio-hill)" opacity=".5" />
      <path d="M79 214c123-4 136 21 271-61m-100 68q66-17 100-42" stroke="#effff6" />
      <g fill="#358878" stroke="#307765" strokeLinejoin="round">
        <path d="M124 191Q85 171 70 122M113 181q-29-7-57-20" />
        <path d="M91 162q-29-14-27-54 27 20 27 54M106 177q-43-2-64-22 40-4 64 22" />
        <path d="M101 173q14-37-1-58-9 23 1 58" fill="#80baa5" />
      </g>
      <g className="creator-sheets">
        <rect x="101" y="38" width="127" height="161" rx="7" transform="rotate(-12 164 118)" fill="#347768" />
        <rect x="110" y="31" width="127" height="164" rx="7" transform="rotate(-4 174 113)" fill="#9dcebd" />
        <g transform="rotate(7 180 112)">
          <rect x="121" y="25" width="128" height="167" rx="7" fill="#fffef7" stroke="#b4d7c9" />
          <path d="M138 45h57" stroke="#194e44" strokeWidth="5" strokeLinecap="round" />
          <path d="M138 56h30" stroke="#a0b9aa" strokeWidth="2.5" strokeLinecap="round" />
          <rect x="136" y="68" width="98" height="55" rx="2" fill="#e1f0e8" />
          <circle cx="204" cy="85" r="10" fill="#f5ac61" />
          <path d="M136 98q10 1 27-12t40 14q15-7 31-17v40h-98Z" fill="#9acabc" />
          <path d="M136 106q27 11 61-6t37 0v23h-98Z" fill="url(#studio-hill)" />
          <path d="M136 101q33 3 61 22h-61" fill="#195e57" />
          <path d="M174 96q5 5 10 1m-14-16q4 0 6 3 2-4 6-5" stroke="#255e58" strokeWidth="1.4" />
          <path d="M137 136h94m-94 9h84m-84 9h48" stroke="#b2ccbf" strokeWidth="2.5" strokeLinecap="round" />
          <path className="creator-signature" d="M140 174q34-25 20-9c-18 21 12-4 14 2s13-4 19-2" pathLength="1" stroke="#1a675c" strokeWidth="2" strokeLinecap="round" />
        </g>
      </g>
      <g transform="translate(198 168) rotate(38)">
        <path d="M-7-17 0 0l7-17-7-12Z" fill="#ffd393" stroke="#8c562d" />
        <path d="M0-2v-11" stroke="#81532e" /><circle cy="-13" r="2" fill="#81532e" />
        <path d="M-7-22h14l4-110q-11-8-22 0Z" fill="url(#studio-pen)" />
        <path d="M-11-129h22m-21 43h20m-17 62H7" stroke="#f9c780" strokeWidth="4" />
        <path d="M4-122v28" stroke="#ffe2a1" strokeWidth="3" strokeLinecap="round" />
      </g>
      <path d="m78 47 3 10 10 3-10 3-3 10-3-10-10-3 10-3Zm217 83 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="#e5a151" />
      <path d="M255 21q7-1 10 5 1-6 10-9M44 86q5 0 8 4 1-4 8-6" stroke="#3c7969" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
