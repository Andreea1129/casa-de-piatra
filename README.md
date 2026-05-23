# Casa-de-Piatra

Aplicatie web pentru organizarea unei platforme de reciprocitate la nunti.

## Tehnologii
- Node.js
- Express.js
- SQLite
- EJS
- HTML/CSS/JavaScript
- bcryptjs pentru parole criptate
- Nodemailer cu email simulat in terminal

## Rulare
1. Instalează Node.js LTS.
2. Deschide folderul proiectului in Visual Studio Code.
3. Deschide terminalul in folder.
4. Ruleaza: `npm install`
5. Ruleaza: `npm start`
6. Deschide in browser: `http://localhost:3000`

## Baza de date

Aplicatia foloseste **SQLite** ca sistem de gestiune a bazei de date. Fisierele sunt stocate local in folderul `data/`:
- `app.db` — baza de date principala (utilizatori, nunti, cereri, contracte, recenzii)
- `sessions.db` — sesiunile active ale utilizatorilor

Baza de date este deja populata cu date demo si nu necesită nicio configurare suplimentara.

Fisierele `.db` sunt binare si nu pot fi deschise ca text simplu. Pentru a le vizualiza direct în VS Code, am folosit extensia SQLite Viewer.

## Observații
Emailurile sunt simulate in terminal, ca sa pot demonstra confirmarea contului, resetarea parolei si invitatiile fara configurare Gmail/SMTP.
