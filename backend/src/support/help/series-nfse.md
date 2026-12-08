---
id: series-nfse
titulo: Como configurar as séries da NFS-e
rota: fiscal_series
palavras-chave: [série, séries, numeração, dps, próximo número, série padrão, homologação, produção, nota real, editar série, série não encontrada]
---
## O que é
A série e o próximo número identificam cada declaração (DPS) que o sistema envia ao emissor nacional. Cada série pertence a um ambiente: **Homologação** (teste) ou **Produção** (nota real). Na emissão, o sistema usa a série padrão do ambiente definido no **Tipo de emissão** da empresa (**Cadastros › Empresa**). Quando há apenas uma série compatível, ela é usada automaticamente. Use uma série exclusiva do GestãoNF para evitar repetir números usados em outro sistema.

A tela fica em **Fiscal › Séries e numeração** e está disponível para quem tem a permissão **Séries e numeração**.

## Passo a passo
1. No menu da esquerda, abra **Fiscal** e clique em **Séries e numeração**.
2. Antes de tudo, confira se a empresa tem CPF/CNPJ e município preenchidos em **Cadastros › Empresa**. Sem isso, o botão de cadastrar série fica desativado.
3. Em **Nova série**, escolha o **Ambiente**: o mesmo do **Tipo de emissão** da empresa (**Homologação** para testar, **Produção** para a nota real).
4. Informe o número da **Série** (de 1 a 49999) e o **Próximo número da DPS** (o primeiro número que será usado). Para a nota real, se o CNPJ já emitiu NFS-e por outro sistema, use um número depois do último já usado.
5. Clique em **Cadastrar série**. A numeração só é consumida quando você emite uma nota.
6. Com duas ou mais séries compatíveis disponíveis, use **Usar esta série na emissão** para escolher outra. A série escolhida aparece como **Padrão**.
7. Clique na série cadastrada para abrir **Editar série**. Você pode corrigir o número da série e o próximo número da DPS enquanto a série estiver sem histórico. Depois disso, só é permitido aumentar o próximo número da DPS, e a alteração aparece em **Histórico da numeração** no modal.
8. Para remover uma série sem histórico, clique em **Excluir** e confirme. Séries com reservas de DPS ou avanços de numeração ficam no histórico.

## Problemas comuns
- "Série não encontrada": não há série ativa do ambiente do **Tipo de emissão** da empresa. Cadastre uma série desse ambiente ou ative a existente. Se houver mais de uma, selecione a que deseja usar.
- "Essa numeração já está preenchida, busque a sequência correta para emitir a nota": edite a série e aumente o **Próximo número da DPS** para depois do último número já usado. Depois, emita de novo.
- O botão **Cadastrar série** está desativado: complete CPF/CNPJ e município em **Cadastros › Empresa**.
