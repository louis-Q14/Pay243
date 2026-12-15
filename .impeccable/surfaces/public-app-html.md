---
version: 1
slug: "public-app-html"
primary_target: "public/app.html"
related_targets: ["public/settings.html","public/messages.html"]
---

# Wallet connecté Pay243 (public/app.html, puis settings.html et messages.html)

Mode : Operate. Utilisateur : particulier ou commerçant de la RDC, surtout sur Android, dehors ou en boutique, une main sur le téléphone ; il recharge, envoie, retire et convertit entre francs et dollars plusieurs fois par semaine.
Action : faire une opération d'argent en un geste, et voir où en est son argent.
Contraintes : HTML statique + CSS partagé, pas de build, CSP sans ressources externes, JS existant et tous les identifiants utilisés par le JS gardés (bal-CDF, bal-USD, data-open, data-tab, history, modal…), logo inchangé, MVP en sandbox (aucune donnée inventée), deux chaînes « kongowallet » héritées intouchables.

## Direction contract

THESIS : le wallet n'est plus un tableau de bord avec quatre boutons ; c'est deux poches. Francs à gauche, dollars à droite, cousues par un filet d'or. On fait passer l'argent d'une poche à l'autre pour convertir, on le pose sur un visage pour l'envoyer, on le fait descendre pour le retirer.

OWN-WORLD : trois thèmes mémorisés sur l'appareil (Blanc, Noir, Panda ; au premier lancement, celui du téléphone). Panda est la signature : poche francs noire, poche dollars ivoire, chrome noir (en-tête, barre d'onglets), contenu ivoire. Noir et Blanc gardent la même couture d'or et des poches de deux valeurs voisines. Or brossé #d4ad5a pour la couture, le jeton et les montants actifs ; ivoire #f7f4ec / noir #0d0c0a. Police d'apple.com (SF Pro) comme dans tout le projet ; chiffres tabulaires très grands, serrés. Angles de 2 px, filets ; le cercle est réservé aux jetons et aux visages.

STORY : en ouvrant l'app, on voit ses deux soldes en très grand et ses contacts habituels au-dessus ; on attrape le jeton d'une poche et on le lâche où va l'argent ; une feuille monte du bas, pré-remplie, et ne demande que le montant et le PIN. Sous les poches, « À suivre » dit ce qui est en attente et ce que l'on fait d'habitude ; puis le carnet des opérations.

FIRST VIEWPORT : téléphone 390 × 844. En-tête noir (logo, sélecteur Blanc · Panda · Noir, avatar). Rangée de visages (contacts fréquents tirés de l'historique, plus « Autre »). Les deux poches côte à côte, chaque solde en très grand, couture d'or au milieu, un jeton d'or au pied de chaque poche. En bas des poches, la bande « Retirer vers Mobile Money » où l'on dépose, et « Recharger ». Une ligne d'actions en clair (Recharger, Envoyer, Retirer, Convertir) reste toujours visible : chaque geste a son bouton. Barre d'onglets fixée en bas (Wallet, Convertir, Cartes, Marchand, Messages).

FORM : structure « Les deux poches », carte grounded choisie par l'utilisateur au 4e tour (« casse la structure »). seed:e735348f07b8ca3c. Signature : le jeton qu'on fait glisser à travers la couture d'or ; la poche visée s'éclaire, le téléphone vibre d'un cran, et la feuille monte déjà remplie. Appui long ou clavier sur un jeton : les mêmes actions en liste. Premier lancement : le jeton fait une fois le trajet tout seul. Changement de thème : révélation circulaire depuis le sélecteur. Tout figé sous prefers-reduced-motion.

FINISH : unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
