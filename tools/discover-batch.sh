#!/usr/bin/env bash
# Authoring-time: sequential XHR/DOM discovery for stores that need a real browser.
set -u
export CHROME_PATH="${CHROME_PATH:-$HOME/.local/opt/chrome/opt/google/chrome/chrome}"
export DISPLAY="${DISPLAY:-:1}"
run() {
  echo ""
  echo "################ $1 ################"
  timeout 150 npx tsx tools/xhr.mts "$2" "$1" ${3:-} 2>&1 | tail -32
}
run americanas "https://www.americanas.com.br/s?q=tenis+vans"
run olx        "https://www.olx.com.br/brasil?q=tenis+vans"
run netshoes   "https://www.netshoes.com.br/busca?q=tenis+vans"
run centauro   "https://www.centauro.com.br/busca?q=tenis+vans"
run magalu     "https://www.magazineluiza.com.br/busca/tenis+vans/"
run casasbahia "https://www.casasbahia.com.br/tenis-vans/b"
run enjoei     "https://www.enjoei.com.br/s?q=tenis+vans" --scroll
run shopee     "https://shopee.com.br/search?keyword=tenis%20vans"
run aliexpress "https://pt.aliexpress.com/w/wholesale-tenis-vans.html"
run mercadolivre "https://lista.mercadolivre.com.br/tenis-vans-half-cab"
