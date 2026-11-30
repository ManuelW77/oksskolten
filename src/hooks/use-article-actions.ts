import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { useSWRConfig } from 'swr'
import { apiPatch, apiPost, apiDelete } from '../lib/fetcher'
import { patchCachedArticles } from '../lib/articleLists'
import type { ArticleDetail, ArticleListItem } from '../../shared/types'

export function useArticleActions(article: ArticleDetail | undefined, articleKey: string) {
  const navigate = useNavigate()
  const { mutate: globalMutate, cache } = useSWRConfig()

  const [optimisticBookmark, setOptimisticBookmark] = useState<boolean | undefined>(undefined)
  const [optimisticLiked, setOptimisticLiked] = useState<string | null | undefined>(undefined)
  const [archivingImages, setArchivingImages] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const isBookmarked = optimisticBookmark !== undefined ? optimisticBookmark : !!article?.bookmarked_at
  const isLiked = optimisticLiked !== undefined ? !!optimisticLiked : !!article?.liked_at

  // Reset optimistic state when article changes
  useEffect(() => {
    setOptimisticBookmark(undefined)
    setOptimisticLiked(undefined)
  }, [article?.id])

  // Patch the article in every cached list in place instead of refetching:
  // a refetch would shift an open, scrolled list. Counts (bookmark/like totals
  // live in /api/feeds) are revalidated.
  const syncLists = useCallback((articleId: number, patch: Partial<ArticleListItem>) => {
    patchCachedArticles(cache, globalMutate, a => a.id === articleId, a => ({ ...a, ...patch }))
    void globalMutate('/api/feeds')
  }, [globalMutate, cache])

  const toggleBookmark = useCallback(async () => {
    if (!article) return
    const next = !isBookmarked
    setOptimisticBookmark(next)
    void globalMutate(articleKey, (current: ArticleDetail | undefined) => (
      current ? { ...current, bookmarked_at: next ? new Date().toISOString() : null } : current
    ), false)
    try {
      await apiPatch(`/api/articles/${article.id}/bookmark`, { bookmarked: next })
      void globalMutate(articleKey)
      syncLists(article.id, { bookmarked_at: next ? new Date().toISOString() : null })
    } catch {
      setOptimisticBookmark(undefined)
      void globalMutate(articleKey)
    }
  }, [article, articleKey, isBookmarked, globalMutate, syncLists])

  const toggleLike = useCallback(async () => {
    if (!article) return
    const next = !isLiked
    const nextLikedAt = next ? new Date().toISOString() : null
    setOptimisticLiked(nextLikedAt)
    void globalMutate(articleKey, (current: ArticleDetail | undefined) => (
      current ? { ...current, liked_at: nextLikedAt } : current
    ), false)
    try {
      await apiPatch(`/api/articles/${article.id}/like`, { liked: next })
      void globalMutate(articleKey)
      syncLists(article.id, { liked_at: nextLikedAt })
    } catch {
      setOptimisticLiked(undefined)
      void globalMutate(articleKey)
    }
  }, [article, articleKey, isLiked, globalMutate, syncLists])

  const handleArchiveImages = useCallback(async () => {
    if (!article || archivingImages) return
    setArchivingImages(true)
    try {
      await apiPost(`/api/articles/${article.id}/archive-images`)
      setTimeout(() => {
        void globalMutate(articleKey)
        setArchivingImages(false)
      }, 3000)
    } catch {
      setArchivingImages(false)
    }
  }, [article, articleKey, archivingImages, globalMutate])

  const handleDelete = useCallback(() => {
    if (!article) return
    const feedId = article.feed_id
    const articleId = article.id
    void navigate(`/feeds/${feedId}`, { replace: true })
    apiDelete(`/api/articles/${articleId}`)
      .then(() => {
        void globalMutate((key: unknown) =>
          typeof key === 'string' && key.startsWith('/api/feeds'),
        )
      })
      .catch((err) => console.warn('Failed to delete article:', err))
  }, [article, globalMutate, navigate])

  return {
    isBookmarked,
    isLiked,
    archivingImages,
    deleteConfirmOpen,
    setDeleteConfirmOpen,
    toggleBookmark,
    toggleLike,
    handleArchiveImages,
    handleDelete,
  }
}
