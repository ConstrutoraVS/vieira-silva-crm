#!/usr/bin/env bash
# Coloca a foto do Vini no perfil do número do robô. Uso: WHATSAPP_TOKEN=... bash scripts/foto-perfil.sh
set -e
cd "$(dirname "$0")/.."
G=https://graph.facebook.com/v23.0; APP=1203978008728388; NUM=1418991114641113; F=vini.jpg
S=$(curl -s -X POST "$G/$APP/uploads?file_name=$F&file_length=$(stat -c%s $F)&file_type=image/jpeg" -H "Authorization: Bearer $WHATSAPP_TOKEN" | jq -r .id)
H=$(curl -s -X POST "$G/$S" -H "Authorization: OAuth $WHATSAPP_TOKEN" -H "file_offset: 0" --data-binary @$F | jq -r .h)
curl -s -X POST "$G/$NUM/whatsapp_business_profile" -H "Authorization: Bearer $WHATSAPP_TOKEN" -H "Content-Type: application/json" \
  -d "{\"messaging_product\":\"whatsapp\",\"profile_picture_handle\":\"$H\",\"about\":\"Vini, assistente do Diário de Obra\",\"description\":\"Assistente virtual do Diário de Obra (RDO) da Construtora Vieira & Silva.\"}"; echo
curl -s "$G/$NUM/whatsapp_business_profile?fields=about,profile_picture_url" -H "Authorization: Bearer $WHATSAPP_TOKEN" | cut -c1-120; echo
