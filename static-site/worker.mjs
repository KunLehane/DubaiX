const plans = new Map([['standard', 'Standard - AED 200 per year'], ['premium', 'Premium - AED 800 per year']]);

// The listing page is served by WordPress at request time, outside the static build.
function annualListings(html) {
  const field = `<div class="dx-form-row">
    <label class="dx-form-label" for="dx-plan">Annual listing plan <span class="dx-required" aria-label="required">*</span></label>
    <select id="dx-plan" name="dx_plan" class="dx-form-input" required>
      <option value="">Choose your plan</option>
      ${Array.from(plans, ([key, label]) => `<option value="${key}">${label}</option>`).join('')}
    </select>
  </div>
  <script>
    document.querySelectorAll('a[data-dx-plan]').forEach(function(link) {
      link.addEventListener('click', function() {
        document.getElementById('dx-plan').value = link.dataset.dxPlan;
      });
    });
  </script>`;
  return html
    .replace('Free Listing or Premium', 'Standard or Premium')
    .replace('Free vs Premium', 'Standard vs Premium')
    .replace('>Free</span>', '>Standard</span>')
    .replace('>$0<span', '>AED 200<span').replace(' / forever', ' / year')
    .replace('Everything in Free', 'Everything in Standard')
    .replace('href="#submit-form" class="dx-btn dx-btn-outline">Get Started Free', 'href="#submit-form-section" data-dx-plan="standard" class="dx-btn dx-btn-outline">Choose Standard')
    .replace('href="#submit-form" class="dx-btn dx-btn-primary">Go Premium', 'href="#submit-form-section" data-dx-plan="premium" class="dx-btn dx-btn-primary">Choose Premium')
    .replace('between Free and Premium', 'between Standard and Premium')
    .replace('Free is a basic', 'Standard is a basic')
    .replace('from Free to Premium', 'from Standard to Premium')
    .replace('Existing free listings', 'Standard listings')
    .replace('Free listings can', 'Standard listings can')
    .replace('Premium is billed annually at AED 800', 'Annual fees are AED 200 for Standard and AED 800 for Premium')
    .replace('Free listings are free, forever. Premium is AED 800 a year, billed once, no auto-renewal.', 'Standard costs AED 200 per year and Premium costs AED 800 per year. Neither plan renews automatically.')
    .replace('Most listings go live within 48 hours of submission.', 'We review submissions within 48 hours.')
    .replace('We will review your listing and get it live within 48 hours.', 'We will review your listing within 48 hours and email you about payment.')
    .replace('Listings go live within 48 hours, free of charge. We will email you with next steps.', 'We will email an invoice for your selected annual plan. No automatic renewal.')
    .replace('Submit Listing →', 'Submit for review →')
    .replace('name="action" value="dx_submit_listing">', '$&' + field);
}

const PUBLIC_HOSTS = new Set(['dubaixtra.com', 'www.dubaixtra.com']);
export default {
  async fetch(request, env) {
    const url=new URL(request.url);
    const origin=env.WORDPRESS_ORIGIN;
    const backend=origin ? new URL(origin) : null;
    if(backend && (backend.protocol!=='https:' || backend.origin===url.origin)) return new Response('Invalid backend configuration',{status:503});
    const isAdmin=/^\/(?:wp-admin(?:\/|$)|wp-login\.php)/.test(url.pathname) && url.pathname!=='/wp-admin/admin-post.php';
    if(isAdmin) return backend ? Response.redirect(new URL(url.pathname+url.search,backend),302) : new Response('Admin connection pending',{status:503});
    const dynamic=url.pathname==='/submit-listing/' || url.pathname==='/wp-admin/admin-post.php' || url.pathname==='/wp-comments-post.php' || url.searchParams.has('comments');
    if(dynamic) {
      if(!backend) return new Response('Submissions are being connected. Please try again shortly.',{status:503});
      if(!['GET','HEAD','POST'].includes(request.method)) return new Response('Method not allowed',{status:405});
      let listing;
      if(request.method==='POST') {
        if(request.headers.get('origin')!==url.origin) return new Response('Invalid form origin',{status:403});
        const size=Number(request.headers.get('content-length')||0);
        if(size>10*1024*1024) return new Response('Upload too large',{status:413});
        if(!['/wp-admin/admin-post.php','/wp-comments-post.php'].includes(url.pathname)) return new Response('Method not allowed',{status:405});
        if(url.pathname==='/wp-admin/admin-post.php') {
          const form=await request.clone().formData();
          if(form.get('action')!=='dx_submit_listing') return new Response('Invalid form action',{status:400});
          const plan = plans.get(form.get('dx_plan'));
          if(!plan) return new Response('Please reload the listing page and choose an annual plan.',{status:400});
          // WordPress includes this private submitter field in draft notifications.
          // Never set the public tier or mark an application paid on submission.
          const name = form.get('contact_name');
          if(typeof name !== 'string' || !name.trim()) return new Response('Contact name required',{status:400});
          form.set('contact_name', name.trim() + ' [' + plan + ']');
          listing = form;
        }
      }
      const target=new URL(url.pathname+url.search,backend);target.searchParams.delete('comments');
      const headers=new Headers(request.headers);
      // Public forms never forward an admin session or client authentication to WordPress.
      for(const key of ['cookie','authorization','host','cf-connecting-ip','x-forwarded-for']) headers.delete(key);
      headers.set('origin',backend.origin);headers.set('referer',new URL('/submit-listing/',backend).href);
      if(listing) {
        headers.delete('content-type');
        headers.delete('content-length');
      }
      const upstream=await fetch(target,{method:request.method,headers,body:request.method==='POST'?(listing || request.body):undefined,redirect:'manual'});
      const out=new Headers(upstream.headers);
      out.delete('set-cookie');out.delete('content-length');out.set('cache-control','no-store');
      if(!PUBLIC_HOSTS.has(url.host))out.set('x-robots-tag','noindex, nofollow');
      const location=out.get('location');
      if(location) {
        const dest=new URL(location,target);
        if(dest.origin===backend.origin || PUBLIC_HOSTS.has(dest.host)) out.set('location',url.origin+dest.pathname+dest.search+dest.hash);
      }
      if((out.get('content-type')||'').includes('text/html')) {
        let html=await upstream.text();
        if(url.pathname==='/submit-listing/') html=annualListings(html);
        for(const host of [backend.origin,'https://dubaixtra.com','http://dubaixtra.com'])html=html.replaceAll(host,url.origin);
        return new Response(html,{status:upstream.status,headers:out});
      }
      return new Response(upstream.body,{status:upstream.status,headers:out});
    }
    if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405});
    if(url.searchParams.has('s')) url.pathname='/search/';
    const response=await env.ASSETS.fetch(new Request(url,request));
    const result=new Response(response.body,response);
    if(!PUBLIC_HOSTS.has(url.host))result.headers.set('x-robots-tag','noindex, nofollow');
    return result;
  }
};
