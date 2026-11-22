/* 公式字符串实体还原：只用于 KaTeX 入参，不碰 Markdown 正文与代码块。
 * 渲染管线会 escapeHtml 整行文本（> → &gt;），行内公式是在转义后的文本上提取的，
 * 于是 data-math 会带实体；KaTeX 不认 HTML 实体，会按错误样式把源码标红。
 * 这里做两层反转义，兼容源文档本身就写了 &gt; 而被再转义一层的情况。
 * `&` 是 LaTeX 对齐环境里的合法字符，只在它是已知实体的一部分时才还原。 */
export function decodeMathEntities(value) {
  const one = (s) => String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
  return one(one(value));
}
