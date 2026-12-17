/**
 * Classes de position du toast de confirmation de scan (App).
 * Mobile : haut + safe-area ; desktop (sm+) : bas inchangé (`bottom-6`).
 */
export const SCAN_TOAST_POSITION_CLASS =
  'fixed left-1/2 z-[60] max-w-sm -translate-x-1/2 ' +
  'top-[calc(1.5rem+env(safe-area-inset-top,0px))] ' +
  'sm:top-auto sm:bottom-6'
