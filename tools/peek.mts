const UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
const res=await fetch(process.argv[2]!,{headers:{'user-agent':UA,'accept-language':'pt-BR,pt;q=0.9'}})
const t=await res.text()
console.log('status',res.status,'bytes',t.length)
console.log(t.replace(/<script[\s\S]*?<\/script>/g,'').replace(/\s+/g,' ').slice(0,900))
