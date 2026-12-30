/**
 * Crisp inline SVG icon primitives for DSH Connect Doubao.
 *
 * Zero third-party icon dependencies (keeps lib/client.js self-contained and
 * compliant with the host's __ModuleLoader__ external table). Uniform 1.65px
 * geometric stroke weight with rounded joins and caps.
 *
 * @module dsh-connect-doubao/client-icons
 */
import type { ReactElement } from 'react'

export interface IconProps {
  size?: number
  className?: string
}

const baseProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
  ...(className !== undefined ? { className } : {}),
})

/** Stylized geometric Doubao emblem (organic twin-petal bean + inner spark). */
export function DoubaoBrandIcon({ size = 16, className }: IconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...(className !== undefined ? { className } : {})}
    >
      <path
        d="M12 2.75C7.1 2.75 3.5 6.55 3.5 11.4C3.5 16.55 7.45 21.25 12.25 21.25C17.1 21.25 20.5 17.5 20.5 12.55C20.5 7.2 16.95 2.75 12 2.75Z"
        stroke="currentColor"
        strokeWidth="1.75"
        fill="currentColor"
        fillOpacity="0.12"
      />
      <path
        d="M12 7.2L13.35 10.65L16.8 12L13.35 13.35L12 16.8L10.65 13.35L7.2 12L10.65 10.65L12 7.2Z"
        fill="currentColor"
      />
    </svg>
  )
}

/**
 * Navigation icon registered into DSH `settings.section.icon` (`id: 'dsh-connect-doubao'`).
 * Receives `{ size, active }` from the host settings shell.
 */
export function DoubaoNavIcon(props: { size?: number; active?: boolean }): ReactElement {
  const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12 2.75C7.1 2.75 3.5 6.55 3.5 11.4C3.5 16.55 7.45 21.25 12.25 21.25C17.1 21.25 20.5 17.5 20.5 12.55C20.5 7.2 16.95 2.75 12 2.75Z"
        stroke="currentColor"
        strokeWidth="1.8"
        fill="currentColor"
        fillOpacity={props.active ? '0.2' : '0.08'}
      />
      <path
        d="M12 7.1L13.4 10.6L16.9 12L13.4 13.4L12 16.9L10.6 13.4L7.1 12L10.6 10.6L12 7.1Z"
        fill="currentColor"
      />
    </svg>
  )
}

export function SparkPointsIcon({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12 3L14.2 9.2L20.5 11.5L14.2 13.8L12 20L9.8 13.8L3.5 11.5L9.8 9.2L12 3Z" fill="currentColor" fillOpacity="0.16" />
    </svg>
  )
}

export function ChevronDownIcon({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6 9L12 15L18 9" />
    </svg>
  )
}

export function ChevronRightIcon({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9 6L15 12L9 18" />
    </svg>
  )
}

export function RefreshIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M21 12A9 9 0 1 1 18.36 5.64" />
      <path d="M21 3V8H16" />
    </svg>
  )
}

export function PinIcon({ size = 13, className, filled = false }: IconProps & { filled?: boolean }): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path
        d="M12 17V22M9 3H15L14 10L17 13V15H7V13L10 10L9 3Z"
        fill={filled ? 'currentColor' : 'none'}
        fillOpacity={filled ? '0.22' : '0'}
      />
    </svg>
  )
}

export function ZapBoltIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M13 2L4.5 13H11.5L10.5 22L19.5 11H12.5L13 2Z" fill="currentColor" fillOpacity="0.14" />
    </svg>
  )
}

export function EyeVisionIcon({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.5 12C4.6 8 8 6 12 6C16 6 19.4 8 21.5 12C19.4 16 16 18 12 18C8 18 4.6 16 2.5 12Z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  )
}

export function SearchIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20L16.2 16.2" />
    </svg>
  )
}

export function GiftCheckinIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3" y="8" width="18" height="4" rx="1" />
      <path d="M12 8V21M5 12V20C5 20.6 5.4 21 6 21H18C18.6 21 19 20.6 19 20V12" />
      <path d="M12 8C12 5.5 9.5 3.5 7.5 4.8C6 5.8 7 8 9.5 8H12ZM12 8C12 5.5 14.5 3.5 16.5 4.8C18 5.8 17 8 14.5 8H12Z" />
    </svg>
  )
}

export function CheckCircleIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.2L10.8 14.5L15.6 9.5" />
    </svg>
  )
}

export function ImageGenIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="M21 15.5L16 10.5L6.5 20" />
    </svg>
  )
}

export function VideoGenIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.5" y="5.5" width="14" height="13" rx="2.2" />
      <path d="M16.5 10L21.5 7.5V16.5L16.5 14" />
    </svg>
  )
}

export function MusicGenIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9 18V6L20 4V16" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="17.5" cy="16" r="2.5" />
    </svg>
  )
}

export function ChartVisIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4 19.5H20" />
      <rect x="5.5" y="11" width="3" height="6" rx="0.8" />
      <rect x="10.5" y="7" width="3" height="10" rx="0.8" />
      <rect x="15.5" y="4.5" width="3" height="12.5" rx="0.8" />
    </svg>
  )
}

export function WandMediaIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M15 4V2M15 16V14M8 9H10M20 9H22M17.8 6.2L19.2 4.8M17.8 11.8L19.2 13.2M12.2 6.2L10.8 4.8" />
      <path d="M3 21L13.5 10.5" strokeWidth="2" />
    </svg>
  )
}

export function DocOfficeIcon({ size = 15, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M14 3H7C5.9 3 5 3.9 5 5V19C5 20.1 5.9 21 7 21H17C18.1 21 19 20.1 19 19V8L14 3Z" />
      <path d="M14 3V8H19M8.5 13H15.5M8.5 16.5H13" />
    </svg>
  )
}

export function TerminalCliIcon({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M7.5 10L10.5 12.5L7.5 15M12.5 15H16.5" />
    </svg>
  )
}

export function SlidersIcon({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4 6H20M4 12H20M4 18H20" />
      <circle cx="9" cy="6" r="2" fill="currentColor" />
      <circle cx="15" cy="12" r="2" fill="currentColor" />
      <circle cx="10" cy="18" r="2" fill="currentColor" />
    </svg>
  )
}

export function ShieldCheckIcon({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12 3L4.5 6.2V11.5C4.5 16.3 7.7 20.2 12 21.5C16.3 20.2 19.5 16.3 19.5 11.5V6.2L12 3Z" />
      <path d="M9 12.2L11.2 14.4L15.5 10" />
    </svg>
  )
}

export function XCloseIcon({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6 6L18 18M18 6L6 18" />
    </svg>
  )
}
