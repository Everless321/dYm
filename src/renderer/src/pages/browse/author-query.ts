export const AUTHOR_QUERY_PARAM = 'author'

/** 视频浏览按作者精确筛选的唯一身份（sec_uid）URL */
export function browseUrlForAuthor(secUid: string): string {
  return `/browse?${AUTHOR_QUERY_PARAM}=${encodeURIComponent(secUid)}`
}

export function readAuthorQuery(params: URLSearchParams): string {
  return (params.get(AUTHOR_QUERY_PARAM) ?? '').trim()
}
