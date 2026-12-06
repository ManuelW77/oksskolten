import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { Dialog, DialogPortal, DialogOverlay, DialogTitle } from '../ui/dialog'
import { ArticleDetail } from './article-detail'

interface ArticleOverlayProps {
  articleUrl: string | null
  onClose: () => void
}

export function ArticleOverlay({ articleUrl, onClose }: ArticleOverlayProps) {
  return (
    <Dialog open={!!articleUrl} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogPortal>
        <DialogOverlay className="duration-300" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-[70] w-full md:w-2/3 bg-bg shadow-2xl overflow-y-auto overscroll-contain data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right duration-300"
          aria-describedby={undefined}
          data-keyboard-nav-passthrough=""
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <DialogTitle className="sr-only">Article</DialogTitle>
          {/* Close button */}
          <div className="sticky top-0 z-10 flex items-center min-h-[3rem] px-3 pb-1 bg-bg/80 backdrop-blur-sm border-b border-border" style={{ paddingTop: 'var(--safe-area-inset-top)' }}>
            <button
              onClick={onClose}
              className="flex items-center justify-center w-11 h-11 rounded-full bg-hover active:opacity-70 transition-colors"
              aria-label="Close"
            >
              <X className="w-6 h-6 text-text" strokeWidth={2.25} />
            </button>
          </div>
          {articleUrl && <ArticleDetail articleUrl={articleUrl} />}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  )
}
