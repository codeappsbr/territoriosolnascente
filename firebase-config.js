/* ============================================================================
   CONFIGURAÇÃO DO BANCO DE DADOS — Firebase Realtime Database
   ============================================================================
   Para o site sincronizar entre celulares/computadores, TODOS os aparelhos
   precisam apontar para este MESMO endereço.

   Este endereço é o banco Realtime Database do seu projeto Firebase:
   https://console.firebase.google.com/project/mapa-territorio-6d698/database

   O que precisa estar assim no console do Firebase (aba "Regras"):
     {
       "rules": {
         ".read": true,
         ".write": true
       }
     }

   ⚠️ Se um dia você criar um banco NOVO (em outro projeto Firebase),
   troque a URL abaixo pela nova (sem barra no final) e suba este arquivo.
   ============================================================================ */

window.FIREBASE_CONFIG = {
  // URL base do Realtime Database (sem barra no final).
  databaseURL: 'https://mapa-territorio-6d698-default-rtdb.firebaseio.com',

  // A cada quantos milissegundos o app verifica mudanças feitas em outros aparelhos.
  // 4000 ms = 4 segundos.
  syncIntervalMs: 4000
};
