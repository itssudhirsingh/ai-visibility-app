import { callAIForJson, aiErrorResponse } from '@/lib/ai'

export async function POST(req: Request) {
  try {
    const { url, text: inputText } = await req.json()
    if (!url && !inputText) return Response.json({ error: 'URL or text required' }, { status: 400 })

    let pageText = inputText || ''
    let fetchedUrl = ''

    // Fetch page if URL provided
    if (url && !inputText) {
      let targetUrl = url.trim()
      if (!/^https?:\/\//i.test(targetUrl)) targetUrl = `https://${targetUrl}`
      fetchedUrl = targetUrl
      try {
        const pageRes = await fetch(targetUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NotionCueBot/1.0)' },
          signal: AbortSignal.timeout(8000)
        })
        const html = await pageRes.text()
        pageText = html
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 5000)
      } catch (e) {
        return Response.json({ error: 'Could not fetch page. Try pasting the text directly.' }, { status: 400 })
      }
    }

    if (!pageText.trim()) return Response.json({ error: 'No content to analyse.' }, { status: 400 })

    const data = await callAIForJson({
      system: 'You are an AEO content analyst. Score content for AI engine readability and citation likelihood. Always respond with valid JSON only — no markdown, no code fences.',
      user: `Analyse this content for AI readability and AEO citation potential:

"""${pageText.slice(0, 3000)}"""

Return ONLY this JSON:
{
  "overall_score": <0-100>,
  "grade": "<A|B|C|D|F>",
  "summary": "<2 sentence plain-English verdict on how AI-ready this content is>",
  "scores": {
    "bluf_score": <0-100, does it answer the question in first 2 sentences>,
    "answer_density": <0-100, ratio of direct answers to total words>,
    "structure_score": <0-100, headings hierarchy, bullets, scannable format>,
    "sentence_clarity": <0-100, avg sentence length, jargon level, plain language>,
    "faq_presence": <0-100, presence of Q&A blocks or definition sections>,
    "first_100_words": "<quote the actual first 100 words of the content>"
  },
  "issues": [
    {"type": "critical|warning|info", "title": "<issue title>", "desc": "<specific issue found in this content>"},
    {"type": "critical|warning|info", "title": "<issue title>", "desc": "<specific issue found>"},
    {"type": "critical|warning|info", "title": "<issue title>", "desc": "<specific issue found>"}
  ],
  "rewrite_suggestion": "<rewrite the opening 2-3 sentences of this content using BLUF structure — make it AI-citation-ready>",
  "keyword_clusters": ["<main topic>", "<subtopic>", "<subtopic>", "<subtopic>"]
}`,
      temperature: 0.3,
      maxTokens: 1500,
    })

    return Response.json({ ...data as Record<string, unknown>, source_url: fetchedUrl })

  } catch (err) {
    console.error('Readability error:', err)
    return aiErrorResponse(err)
  }
}
