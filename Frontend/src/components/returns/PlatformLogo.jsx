const LOGO_CONFIG = {
  AMAZON: {
    bg: 'bg-[#232F3E]',
    ring: 'ring-amber-400/30',
    render: (size) => (
      <svg viewBox="0 0 48 48" className={size} fill="none" aria-hidden="true">
        <text
          x="24"
          y="25"
          textAnchor="middle"
          fill="#FFFFFF"
          fontSize="24"
          fontWeight="800"
          fontFamily="system-ui, -apple-system, sans-serif"
        >
          a
        </text>
        <path
          d="M11 31.5C17.5 36.5 29.5 36.5 36.5 31"
          stroke="#FF9900"
          strokeWidth="3.2"
          strokeLinecap="round"
        />
        <path
          d="M32.5 29.5L37.3 30.6L35.6 35.2"
          stroke="#FF9900"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  },
  FLIPKART: {
    bg: 'bg-[#2874F0]',
    ring: 'ring-blue-400/30',
    render: (size) => (
      <svg viewBox="0 0 48 48" className={size} fill="none" aria-hidden="true">
        <path
          d="M17 15C17 11.7 20.1 9.5 24 9.5C27.9 9.5 31 11.7 31 15"
          stroke="#FFE500"
          strokeWidth="2.8"
          strokeLinecap="round"
        />
        <rect x="11" y="15" width="26" height="23" rx="5" fill="#FFE500" />
        <path
          d="M21 21.5H28.5M21 21.5V33M21 27.2H27"
          stroke="#2874F0"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  },
  MEESHO: {
    bg: 'bg-gradient-to-br from-[#6B1258] via-[#A91B6E] to-[#F43397]',
    ring: 'ring-pink-400/30',
    render: (size) => (
      <svg viewBox="0 0 48 48" className={size} fill="none" aria-hidden="true">
        <path
          d="M11 32V20.5C11 17.5 13.4 15.5 16 15.5C18.6 15.5 20.5 17.2 21.3 19.3C22.2 17.2 24.3 15.5 26.8 15.5C29.8 15.5 32 17.7 32 20.8V32"
          stroke="#FFFFFF"
          strokeWidth="3.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M21.3 19.3V32" stroke="#FFFFFF" strokeWidth="3.6" strokeLinecap="round" />
        <circle cx="37" cy="16.5" r="2.6" fill="#FFD166" />
      </svg>
    )
  },
  ZOMATO: {
    bg: 'bg-[#E23744]',
    ring: 'ring-rose-400/30',
    render: (size) => (
      <svg viewBox="0 0 48 48" className={size} fill="none" aria-hidden="true">
        <path
          d="M14 16H34L15 32H34"
          stroke="#FFFFFF"
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  },
  SWIGGY: {
    bg: 'bg-[#FC8019]',
    ring: 'ring-orange-400/30',
    render: (size) => (
      <svg viewBox="0 0 48 48" className={size} fill="none" aria-hidden="true">
        <path
          d="M24 9C17.4 9 12.5 14 12.5 20.4C12.5 28.8 24 39 24 39C24 39 35.5 28.8 35.5 20.4C35.5 14 30.6 9 24 9Z"
          fill="#FFFFFF"
        />
        <path
          d="M27.5 16.5C25.5 15.3 21.5 15.7 21.5 18.2C21.5 20.8 27.8 20.4 27.8 23.4C27.8 26.2 23.2 26.8 20.5 25.3"
          stroke="#FC8019"
          strokeWidth="2.8"
          strokeLinecap="round"
        />
      </svg>
    )
  }
};

export default function PlatformLogo({ platformId, size = 'md', className = '' }) {
  const cfg = LOGO_CONFIG[String(platformId || '').toUpperCase()] || LOGO_CONFIG.AMAZON;
  const boxClass =
    size === 'lg'
      ? 'w-14 h-14 rounded-2xl'
      : size === 'sm'
        ? 'w-9 h-9 rounded-xl'
        : 'w-12 h-12 rounded-2xl';
  const svgClass = size === 'lg' ? 'w-10 h-10' : size === 'sm' ? 'w-6 h-6' : 'w-8 h-8';

  return (
    <div
      className={`${boxClass} ${cfg.bg} ring-4 ${cfg.ring} shadow-md flex items-center justify-center shrink-0 select-none ${className}`}
    >
      {cfg.render(svgClass)}
    </div>
  );
}

