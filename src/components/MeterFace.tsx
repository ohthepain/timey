import { memo, useContext } from 'react';
import { DesignContext } from './design';

const ticks = Array.from({ length: 81 }, (_, index) => {
  const i = index - 40;
  const size = i % 10 === 0 ? 25 : i % 5 === 0 ? 17 : 10;
  return { i, size };
});

type ScaleProps = { fraction: number; limit: number };

function LinearMeter({ fraction, limit }: ScaleProps) {
  return (
    <svg className="linear-meter" viewBox="0 0 520 192" aria-hidden="true">
      <g fill="currentColor" fontWeight="bold" fontSize="16" letterSpacing="1.5">
        <text x="20" y="24">
          EARLY
        </text>
        <text x="260" y="24" textAnchor="middle" fill="var(--accent)">
          ON TIME
        </text>
        <text x="500" y="24" textAnchor="end">
          LATE
        </text>
      </g>
      <LinearScale limit={limit} />
      <g transform={`translate(${260 + 232 * fraction} 0)`} fill="var(--accent)">
        <path d="M-11 37h22L0 52Z" />
        <rect y="54" x="-3" width="6" height="84" />
      </g>
    </svg>
  );
}

function Gear() {
  return (
    <g fill="url(#brass)">
      {Array.from({ length: 16 }, (_, i) => (
        <rect key={i} width="7" height="10" x="-3.5" y="-39" transform={`rotate(${i * 22.5})`} />
      ))}
      <circle r="28" fill="none" stroke="url(#brass)" strokeWidth="10" />
      {[0, 60, 120].map((angle) => (
        <rect key={angle} width="6" height="50" x="-3" y="-25" transform={`rotate(${angle})`} />
      ))}
      <circle r="10" />
      <circle r="4" fill="#3e271b" />
    </g>
  );
}

const Clockwork = memo(function Clockwork() {
  return (
    <g>
      <defs>
        <linearGradient id="brass" x1="0" y1="0" x2="0.8" y2="1">
          <stop stopColor="#916237" />
          <stop offset=".25" stopColor="#ffe2a0" />
          <stop offset=".55" stopColor="#b47a39" />
          <stop offset=".8" stopColor="#ffe1a0" />
          <stop offset="1" stopColor="#75451f" />
        </linearGradient>
      </defs>
      <g fill="none" stroke="url(#brass)">
        <path d="M25 223A239 239 0 0 1 495 223" strokeWidth="6" />
        <path d="M17 223A247 247 0 0 1 503 223" strokeWidth="2" />
        <path d="M120 266H213L227 252H293L307 266H400" strokeWidth="2" />
      </g>
      {[1, -1].map((side) => (
        <g key={side} transform={`translate(${260 + side * 92} 228) scale(${side * 0.66} .66)`}>
          <Gear />
          <g transform="translate(51 -25) scale(.55)">
            <Gear />
          </g>
        </g>
      ))}
    </g>
  );
});

function DialTick({ i, radius, size }: { i: number; radius: number; size: number }) {
  const target = Math.abs(i) <= 4;
  return (
    <g stroke={target ? 'var(--accent)' : 'currentColor'}>
      <line y1={-radius} y2={-radius + size} strokeWidth={size / 9 + 0.6} />
      <line className="rim" y1={-radius - 5} y2={-radius - 13} strokeWidth={5} opacity={target ? 1 : 0.22} />
    </g>
  );
}

function Dial({ fraction, limit }: ScaleProps) {
  const design = useContext(DesignContext);
  const vintage = design === 'Analogue';
  const { radius, sweep, height, labelY } = vintage
    ? { radius: 298, sweep: 48, height: 240, labelY: 226 }
    : { radius: 212, sweep: 78, height: 298, labelY: 270 };
  const pivot = radius + 55;
  return (
    <svg className="dial" viewBox={`0 0 520 ${height}`} aria-hidden="true">
      {design === 'Steampunk' && <Clockwork />}
      <g transform={`translate(260 ${pivot})`}>
        <path d={`M0 0 L-29 ${-radius} h58 Z`} fill="var(--accent)" opacity=".09" />
        <path d={`M0 0V${-radius}`} stroke="currentColor" strokeDasharray="3 6" opacity=".4" />
        <DialScale limit={limit} radius={radius} sweep={sweep} />
        <g transform={`rotate(${fraction * sweep})`} className="needle">
          <path d={`M-5 0 L-1.5 ${-radius - 15}h3L5 0Z`} fill="var(--accent)" />
        </g>
        <circle r="21" fill="var(--face)" stroke="var(--rim)" strokeWidth="3" />
        <circle r="12" fill="var(--accent)" />
        <circle r="5" fill="var(--face)" />
      </g>
      <text
        x="260"
        y={design === 'Steampunk' ? 13 : 22}
        textAnchor="middle"
        fill="var(--accent)"
        fontSize="16"
        letterSpacing="2"
        fontWeight="bold"
      >
        ON TIME
      </text>
      <g fill="currentColor" fontSize="16" fontWeight="600" letterSpacing="1.6">
        <text x="34" y={labelY}>
          EARLY
        </text>
        <text x="486" y={labelY} textAnchor="end">
          LATE
        </text>
      </g>
    </svg>
  );
}

type ReadingProps = { value: number | null; placeholder: string };
function Reading({ value, placeholder }: ReadingProps) {
  return (
    <div className="reading">
      {value === null ? (
        placeholder
      ) : (
        <>
          <strong className="offset">{Math.abs(value).toLocaleString('en', { maximumFractionDigits: 2 })} ms</strong>{' '}
          {value === 0 ? 'on time' : value < 0 ? 'early' : 'late'}
        </>
      )}
    </div>
  );
}
export function MeterFace({ value, limit, placeholder }: ReadingProps & { limit: number }) {
  const Scale = useContext(DesignContext) === 'Precision' ? LinearMeter : Dial;
  const offset = value ?? 0;

  const fraction = offset / limit;

  return (
    <div className="meter-face">
      <Scale fraction={fraction} limit={limit} />
      <Reading value={value} placeholder={placeholder} />
    </div>
  );
}

const LinearScale = memo(function LinearScale({ limit }: { limit: number }) {
  return ticks.map(({ i }) => (
    <g key={i} transform={`translate(${260 + i * 5.8} 0)`}>
      <line
        y1={i % 10 === 0 ? 65 : 96}
        y2="136"
        strokeWidth="1.8"
        stroke={i === 0 ? 'var(--accent)' : 'currentColor'}
      />
      {i % 10 === 0 && (
        <text y="165" fontSize="16" textAnchor="middle" fill="currentColor">
          {(i * limit) / 40}
        </text>
      )}
    </g>
  ));
});

const DialScale = memo(function DialScale({ limit, radius, sweep }: { limit: number; radius: number; sweep: number }) {
  return ticks.map(({ i, size }) => (
    <g key={i} transform={`rotate(${(i * sweep) / 40})`}>
      <DialTick size={size} i={i} radius={radius} />
      {i % 10 === 0 && (
        <text y={-radius + 49} textAnchor="middle" fontSize="17" fill="currentColor">
          {(i * limit) / 40}
        </text>
      )}
    </g>
  ));
});
