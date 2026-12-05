function allowCloudflareBotDetection(response) {
    const policy = response.headers.get('Content-Security-Policy');
    if (
        response.status !== 200 ||
        !response.headers.get('Content-Type')?.startsWith('text/html') ||
        !policy?.includes("script-src 'self'")
    ) {
        return response;
    }

    // Cloudflare attaches this request-specific nonce to its own bot detection
    // script after the proxy returns. Existing application hashes stay in place.
    const nonce = crypto.randomUUID().replaceAll('-', '');
    const withNonce = value => value.replace(/(^|;\s*)script-src(?=\s)/, `$1script-src 'nonce-${nonce}'`);
    const html = new HTMLRewriter().on('meta[http-equiv]', {
        element(element) {
            if (element.getAttribute('http-equiv')?.toLowerCase() !== 'content-security-policy') return;
            const content = element.getAttribute('content');
            if (content) element.setAttribute('content', withNonce(content));
        },
    }).transform(response);
    const result = new Response(html.body, html);
    result.headers.set('Content-Security-Policy', withNonce(policy));
    result.headers.set('Cache-Control', 'private, no-store');
    result.headers.delete('Content-Length');
    result.headers.delete('ETag');
    return result;
}

const worker = {
    async fetch(request) {
        const url = new URL(request.url);
        // proxy /tools path to Cloudflare Pages
        if (url.pathname.startsWith('/tools')) {
            // Strip the '/tools' prefix when proxying to Cloudflare Pages 
            // because the build output sits at the root of the Pages domain.
            const proxiedPath = url.pathname.replace('/tools', '');
            const pagesUrl = `https://innosage-tools.pages.dev${proxiedPath}${url.search}`;
            const response = await fetch(pagesUrl, {
                headers: request.headers,
                method: request.method,
                body: request.body,
                redirect: 'manual'
            });
            if (url.pathname === '/tools' || url.pathname.startsWith('/tools/')) {
                return allowCloudflareBotDetection(response);
            }
            return response;
        }
        // fallback to Firebase Hosting
        // 2. Fallback to Firebase Hosting (Landing Page)
        const firebaseHost = 'https://gen-lang-client-0078708184.web.app';
        const firebaseUrl = `${firebaseHost}${url.pathname}${url.search}`;
        // Clone headers and remove 'host' so fetch automatically sets the correct one
        const headers = new Headers(request.headers);
        headers.delete('host');
        return fetch(firebaseUrl, {
            headers,
            method: request.method,
            body: request.body,
            redirect: 'manual'
        });
    }
};
export default worker;
