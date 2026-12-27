import { useId } from 'react'

type Gear = 'drive' | 'folder'
export function Hardware({ kind }: { kind: Gear }) {
  const id = useId().replace(/[^a-z0-9]/gi, '')
  const url = (key: string) => 'url(#' + id + key + ')'
  const disk = kind === 'drive'
  return (
    <svg className={'hardware ' + kind} viewBox="0 0 68 58" aria-hidden="true">
      <defs>
        <linearGradient id={id + 'case'} x1="0" y1="0" x2="0.25" y2="1">
          <stop stopColor="#fff" />
          <stop offset=".57" stopColor="#eff3fb" />
          <stop offset="1" stopColor="#c2cbda" />
        </linearGradient>
        <linearGradient id={id + 'metal'}>
          <stop stopColor="#909bad" />
          <stop offset=".06" stopColor="#e6ebf4" />
          <stop offset=".55" stopColor="#bcc5d1" />
          <stop offset=".94" stopColor="#f4f7fb" />
          <stop offset="1" stopColor="#858fa2" />
        </linearGradient>
        <linearGradient id={id + 'folder'} x1=".1" y1="0" x2=".3" y2="1">
          <stop stopColor="#83d8ff" />
          <stop offset="1" stopColor="#3399fa" />
        </linearGradient>
        <radialGradient id={id + 'shadow'}>
          <stop stopColor="#344975" stopOpacity=".26" />
          <stop offset="1" stopColor="#344975" stopOpacity="0" />
        </radialGradient>
      </defs>
      {disk && (
        <>
          <ellipse cx="34" cy="51" rx="34" ry="6" fill={url('shadow')} />
          <rect x="5" y="33" width="58" height="17" rx="5" fill={url('metal')} stroke="#8796ac" />
          <path
            d="m6 34 8-22q1-4 6-4h28q5 0 6 4l8 22q2 5-4 5H10q-6 0-4-5"
            fill={url('case')}
            stroke="#a8b5c9"
          />
          <path d="M18 13h32" stroke="#fff" strokeWidth="2" />
          <rect x="11" y="42" width="31" height="3" rx="1.5" fill="#5b6c81" />
          <circle cx="55" cy="44" r="2.4" fill="#12b880" stroke="#f6fffa" />
        </>
      )}
      {kind === 'folder' && (
        <>
          <path d="M4 14q0-5 5-5h17l6 6h27q5 0 5 5v25H4z" fill="#288de9" />
          <rect x="7" y="18" width="54" height="24" rx="3" fill="#e2f8ff" />
          <rect
            x="3"
            y="21"
            width="62"
            height="30"
            rx="5"
            fill={url('folder')}
            stroke="#37a3fa"
            strokeWidth=".6"
          />
        </>
      )}
    </svg>
  )
}
