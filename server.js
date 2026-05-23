const express = require('express');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 3000;
const DB_FILE = path.join(__dirname, 'data', 'app.db');
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');

fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new sqlite3.Database(DB_FILE);
const upload = multer({ dest: UPLOAD_DIR });

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  store: new SQLiteStore({ db: 'sessions.db', dir: './data' }),
  secret: 'casa-de-piatra-secret-schimba-in-productie',
  resave: false,
  saveUninitialized: false
}));

function redirectBack(req, res, fallback = '/') {
  return res.redirect(req.get('Referrer') || fallback);
}

// Email simulat - nu necesita transporter, compatibil cu orice versiune nodemailer
function sendMail(to, subject, html) {
  console.log(`
--- EMAIL SIMULAT ---
Către: ${to}
Subiect: ${subject}

${html.replace(/<[^>]*>/g, '')}

--- SFARSIT EMAIL ---
`);
  return Promise.resolve({ simulated: true });
}

const run = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      err ? reject(err) : resolve(this);
    });
  });

const get = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      err ? reject(err) : resolve(row);
    });
  });

const all = (sql, params = []) =>
  new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      err ? reject(err) : resolve(rows);
    });
  });

async function initDb() {
  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT,
      last_name TEXT,
      email TEXT UNIQUE,
      password_hash TEXT,
      description TEXT,
      profile_image TEXT,
      role TEXT DEFAULT 'nuntas',
      available INTEGER DEFAULT 1,
      confirmed INTEGER DEFAULT 0,
      confirm_token TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS weddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organizer_id INTEGER,
      title TEXT,
      location TEXT,
      event_date TEXT,
      free_seats INTEGER,
      estimated_gift REAL,
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS direct_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wedding_id INTEGER,
      guest_id INTEGER,
      status TEXT DEFAULT 'trimisa',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wedding_id INTEGER,
      guest_id INTEGER,
      status TEXT DEFAULT 'cerere_trimisa',
      organizer_terms INTEGER DEFAULT 0,
      guest_terms INTEGER DEFAULT 0,
      contract_text TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wedding_id INTEGER,
      reviewer_id INTEGER,
      reviewed_id INTEGER,
      stars INTEGER,
      comment TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function auth(req, res, next) {
  if (!req.session.userId) return res.redirect('/login');
  next();
}

async function currentUser(req, res, next) {
  res.locals.user = null;

  if (req.session.userId) {
    res.locals.user = await get('SELECT * FROM users WHERE id = ?', [req.session.userId]);
  }

  next();
}

app.use(currentUser);

function organizerOnly(req, res, next) {
  if (!res.locals.user || res.locals.user.role !== 'organizator') {
    return res.render('message', {
      title: 'Acces interzis',
      message: 'Doar organizatorii au acces la această funcționalitate.'
    });
  }

  next();
}

function nuntasOnly(req, res, next) {
  if (!res.locals.user || res.locals.user.role !== 'nuntas') {
    return res.render('message', {
      title: 'Acces interzis',
      message: 'Doar nuntașii pot folosi această funcționalitate.'
    });
  }

  next();
}

function contractText(wedding, organizer, guest) {
  return `
CONTRACT DE RECIPROCITATE CASA-DE-PIATRA

Eveniment: ${wedding.title}
Locație: ${wedding.location}
Data: ${wedding.event_date}

Date organizator:
${organizer.first_name} ${organizer.last_name}
Email: ${organizer.email}

Date nuntaș:
${guest.first_name} ${guest.last_name}
Email: ${guest.email}

Suma minimă estimată: ${wedding.estimated_gift} RON

Clauză de inflație:
Suma oferită ca dar va fi returnată la un eveniment viitor, ajustată cu rata inflației.

Termeni:
Ambele părți trebuie să accepte termenii și condițiile platformei.
Contractul devine activ doar după acceptarea ambelor părți.
`;
}

async function generateContract(weddingId, guestId) {
  const wedding = await get('SELECT * FROM weddings WHERE id = ?', [weddingId]);
  const organizer = await get('SELECT * FROM users WHERE id = ?', [wedding.organizer_id]);
  const guest = await get('SELECT * FROM users WHERE id = ?', [guestId]);

  let application = await get(
    'SELECT * FROM applications WHERE wedding_id = ? AND guest_id = ?',
    [weddingId, guestId]
  );

  const contract = contractText(wedding, organizer, guest);

  if (!application) {
    const result = await run(`
      INSERT INTO applications (
        wedding_id,
        guest_id,
        status,
        organizer_terms,
        guest_terms,
        contract_text
      )
      VALUES (?, ?, ?, 0, 0, ?)
    `, [weddingId, guestId, 'contract_generat', contract]);

    application = await get('SELECT * FROM applications WHERE id = ?', [result.lastID]);
  } else {
    await run(`
      UPDATE applications
      SET status = ?, contract_text = ?, organizer_terms = 0, guest_terms = 0
      WHERE id = ?
    `, ['contract_generat', contract, application.id]);

    application = await get('SELECT * FROM applications WHERE id = ?', [application.id]);
  }

  return application;
}

async function finalizeContractIfReady(applicationId) {
  const application = await get('SELECT * FROM applications WHERE id = ?', [applicationId]);

  if (
    application &&
    application.status === 'contract_generat' &&
    Number(application.organizer_terms) === 1 &&
    Number(application.guest_terms) === 1
  ) {
    const wedding = await get('SELECT * FROM weddings WHERE id = ?', [application.wedding_id]);
    const guest = await get('SELECT * FROM users WHERE id = ?', [application.guest_id]);
    const organizer = await get('SELECT * FROM users WHERE id = ?', [wedding.organizer_id]);

    if (!wedding || wedding.free_seats < 1) {
      await run(
        'UPDATE applications SET status = ? WHERE id = ?',
        ['respinsa', applicationId]
      );

      await sendMail(
        guest.email,
        'Contract nefinalizat',
        `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Contractul pentru ${wedding.title} nu a putut fi finalizat deoarece nu mai sunt locuri disponibile.</p>`
      );

      await sendMail(
        organizer.email,
        'Contract nefinalizat',
        `<p>Contractul cu ${guest.first_name} ${guest.last_name} nu a putut fi finalizat deoarece nu mai sunt locuri disponibile.</p>`
      );

      return;
    }

    await run(
      'UPDATE applications SET status = ? WHERE id = ?',
      ['contract_semnat', applicationId]
    );

    await run(
      'UPDATE weddings SET free_seats = free_seats - 1 WHERE id = ? AND free_seats > 0',
      [application.wedding_id]
    );

    await sendMail(
      guest.email,
      'Contract semnat',
      `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Contractul pentru nunta ${wedding.title} a fost semnat de ambele părți. Statusul tău este ocupat.</p>`
    );

    await sendMail(
      organizer.email,
      'Contract semnat',
      `<p>Contractul cu ${guest.first_name} ${guest.last_name} pentru nunta ${wedding.title} a fost semnat. Locul este ocupat.</p>`
    );
  }
}

app.get('/', async (req, res) => {
  const { locatie, data, buget_min, buget_max } = req.query;

  const conditions = [];
  const params = [];

  if (locatie) {
    conditions.push('LOWER(w.location) LIKE ?');
    params.push(`%${locatie.toLowerCase()}%`);
  }

  if (data) {
    conditions.push('w.event_date >= ?');
    params.push(data);
  }

  if (buget_min) {
    conditions.push('w.estimated_gift >= ?');
    params.push(Number(buget_min));
  }

  if (buget_max) {
    conditions.push('w.estimated_gift <= ?');
    params.push(Number(buget_max));
  }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

  const weddings = await all(`
    SELECT w.*, u.first_name, u.last_name
    FROM weddings w
    JOIN users u ON u.id = w.organizer_id
    ${where}
    ORDER BY event_date
  `, params);

  res.render('index', { weddings, filters: req.query });
});

app.get('/register', (req, res) => {
  res.render('register', { error: null });
});

app.post('/register', upload.single('profile_image'), async (req, res) => {
  try {
    const { first_name, last_name, email, password, description, role } = req.body;

    if (!first_name || !last_name || !email || !password) {
      return res.render('register', { error: 'Completează câmpurile obligatorii.' });
    }

    const exists = await get('SELECT id FROM users WHERE email = ?', [email]);

    if (exists) {
      return res.render('register', { error: 'Email deja folosit.' });
    }

    const hash = await bcrypt.hash(password, 10);
    const token = uuid();
    const image = req.file ? '/uploads/' + req.file.filename : null;

    await run(`
      INSERT INTO users (
        first_name,
        last_name,
        email,
        password_hash,
        description,
        profile_image,
        role,
        confirm_token,
        confirmed
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `, [
      first_name,
      last_name,
      email,
      hash,
      description,
      image,
      role || 'nuntas',
      token
    ]);

    const confirmationLink = `http://localhost:${PORT}/confirm/${token}`;

    await sendMail(
      email,
      'Confirmare cont Casa-de-Piatra',
      `
      <p>Bună, ${first_name} ${last_name}!</p>
      <p>Confirmă contul accesând link-ul:</p>
      <p>${confirmationLink}</p>
      `
    );

    res.render('message', {
      title: 'Cont creat',
      message: 'Verifică terminalul: acolo apare emailul simulat cu linkul de confirmare.'
    });
  } catch (err) {
    res.render('register', { error: 'Eroare: ' + err.message });
  }
});

app.get('/confirm/:token', async (req, res) => {
  const user = await get('SELECT * FROM users WHERE confirm_token = ?', [req.params.token]);

  if (!user) {
    return res.render('message', {
      title: 'Link invalid',
      message: 'Linkul de confirmare nu este valid sau contul a fost deja confirmat.'
    });
  }

  await run(
    'UPDATE users SET confirmed = 1, confirm_token = NULL WHERE id = ?',
    [user.id]
  );

  res.render('message', {
    title: 'Cont confirmat',
    message: 'Contul tău a fost confirmat. Acum te poți autentifica.'
  });
});

app.get('/login', (req, res) => {
  res.render('login', { error: null });
});

app.post('/login', async (req, res) => {
  const user = await get('SELECT * FROM users WHERE email = ?', [req.body.email]);

  if (!user || !(await bcrypt.compare(req.body.password, user.password_hash))) {
    return res.render('login', { error: 'Email sau parolă incorectă.' });
  }

  if (!user.confirmed) {
    return res.render('login', { error: 'Cont neconfirmat. Confirmă întâi emailul.' });
  }

  req.session.userId = user.id;
  res.redirect(user.role === 'organizator' ? '/dashboard' : '/history');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

app.get('/forgot', (req, res) => {
  res.render('forgot', { message: null, error: null });
});

app.post('/forgot', async (req, res) => {
  const user = await get('SELECT * FROM users WHERE email = ?', [req.body.email]);

  if (!user) {
    return res.render('forgot', {
      message: null,
      error: 'Emailul nu este înregistrat.'
    });
  }

  const newPass = Math.random().toString(36).slice(2, 10);
  const newHash = await bcrypt.hash(newPass, 10);

  await run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);

  await sendMail(
    user.email,
    'Parola nouă Casa-de-Piatra',
    `<p>Bună, ${user.first_name} ${user.last_name}!</p><p>Parola nouă este: <b>${newPass}</b></p>`
  );

  res.render('forgot', {
    message: 'Parola nouă a fost trimisă în terminal prin email simulat.',
    error: null
  });
});

app.get('/dashboard', auth, organizerOnly, async (req, res) => {
  const weddings = await all(
    'SELECT * FROM weddings WHERE organizer_id = ?',
    [req.session.userId]
  );

  const apps = await all(`
    SELECT a.*, w.title, w.event_date, w.location, w.estimated_gift,
           u.first_name, u.last_name
    FROM applications a
    JOIN weddings w ON w.id = a.wedding_id
    JOIN users u ON u.id = a.guest_id
    WHERE w.organizer_id = ?
    ORDER BY a.created_at DESC
  `, [req.session.userId]);

  const invites = await all(`
    SELECT di.*, w.title, w.event_date, w.location,
           u.first_name, u.last_name
    FROM direct_invites di
    JOIN weddings w ON w.id = di.wedding_id
    JOIN users u ON u.id = di.guest_id
    WHERE w.organizer_id = ?
    ORDER BY di.created_at DESC
  `, [req.session.userId]);

  res.render('dashboard', { weddings, apps, invites });
});

app.get('/account', auth, (req, res) => {
  res.render('account', { message: null, error: null });
});

app.post('/account/password', auth, async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.session.userId]);

  if (!(await bcrypt.compare(req.body.old_password, user.password_hash))) {
    return res.render('account', {
      message: null,
      error: 'Parola veche este greșită.'
    });
  }

  const newHash = await bcrypt.hash(req.body.new_password, 10);

  await run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);

  res.render('account', {
    message: 'Parola a fost schimbată.',
    error: null
  });
});

app.post('/account/availability', auth, nuntasOnly, async (req, res) => {
  const available = req.body.available === '1' ? 1 : 0;
  await run('UPDATE users SET available = ? WHERE id = ?', [available, req.session.userId]);
  res.redirect('/account');
});

app.post('/account/delete', auth, async (req, res) => {
  await run('DELETE FROM users WHERE id = ?', [req.session.userId]);
  req.session.destroy(() => res.redirect('/'));
});

app.get('/weddings/new', auth, organizerOnly, (req, res) => {
  res.render('new_wedding', { error: null });
});

app.post('/weddings', auth, organizerOnly, async (req, res) => {
  const {
    title,
    location,
    event_date,
    free_seats,
    estimated_gift,
    description
  } = req.body;

  if (!title || !location || !event_date || free_seats < 1 || estimated_gift < 1) {
    return res.render('new_wedding', {
      error: 'Date invalide sau incomplete.'
    });
  }

  await run(`
    INSERT INTO weddings (
      organizer_id,
      title,
      location,
      event_date,
      free_seats,
      estimated_gift,
      description
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [
    req.session.userId,
    title,
    location,
    event_date,
    free_seats,
    estimated_gift,
    description
  ]);

  res.redirect('/');
});

app.get('/weddings/:id', async (req, res) => {
  const wedding = await get(`
    SELECT w.*, u.first_name, u.last_name, u.email
    FROM weddings w
    JOIN users u ON u.id = w.organizer_id
    WHERE w.id = ?
  `, [req.params.id]);

  const reviews = await all(`
    SELECT r.*, u.first_name, u.last_name
    FROM reviews r
    JOIN users u ON u.id = r.reviewer_id
    WHERE wedding_id = ?
  `, [req.params.id]);

  let alreadyApplied = null;

  if (req.session.userId && wedding) {
    alreadyApplied = await get(
      'SELECT * FROM applications WHERE wedding_id = ? AND guest_id = ?',
      [wedding.id, req.session.userId]
    );
  }

  res.render('wedding', {
    w: wedding,
    reviews,
    alreadyApplied,
    error: null
  });
});

app.post('/weddings/:id/apply', auth, nuntasOnly, async (req, res) => {
  const wedding = await get('SELECT * FROM weddings WHERE id = ?', [req.params.id]);
  const guest = await get('SELECT * FROM users WHERE id = ?', [req.session.userId]);

  if (!wedding || wedding.free_seats < 1) {
    await sendMail(
      guest.email,
      'Cerere imposibilă',
      `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Nu mai sunt locuri libere pentru această nuntă.</p>`
    );

    return res.render('message', {
      title: 'Nu mai sunt locuri',
      message: 'Nu mai sunt locuri libere. Procesul a fost oprit.'
    });
  }

  const exists = await get(
    'SELECT id FROM applications WHERE wedding_id = ? AND guest_id = ?',
    [wedding.id, req.session.userId]
  );

  if (exists) {
    return res.render('message', {
      title: 'Cerere existentă',
      message: 'Ai aplicat deja pentru această nuntă.'
    });
  }

  await run(
    'INSERT INTO applications(wedding_id, guest_id, status) VALUES(?, ?, ?)',
    [wedding.id, req.session.userId, 'cerere_trimisa']
  );

  const organizer = await get('SELECT * FROM users WHERE id = ?', [wedding.organizer_id]);

  await sendMail(
    guest.email,
    'Cerere trimisă',
    `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Cererea ta pentru nunta ${wedding.title} a fost trimisă organizatorului.</p>`
  );

  await sendMail(
    organizer.email,
    'Cerere nouă de participare',
    `<p>${guest.first_name} ${guest.last_name} a aplicat pentru nunta ta: ${wedding.title}.</p>`
  );

  res.render('message', {
    title: 'Cerere trimisă',
    message: 'Cererea ta a fost trimisă organizatorului.'
  });
});

app.post('/applications/:id/organizer-terms', auth, organizerOnly, async (req, res) => {
  const application = await get(`
    SELECT a.*, w.organizer_id, w.title
    FROM applications a
    JOIN weddings w ON w.id = a.wedding_id
    WHERE a.id = ?
  `, [req.params.id]);

  if (!application || application.organizer_id !== req.session.userId) {
    return redirectBack(req, res, '/dashboard');
  }

  if (application.status !== 'contract_generat') {
    return redirectBack(req, res, '/dashboard');
  }

  if (!req.body.organizer_terms) {
    return redirectBack(req, res, '/dashboard');
  }

  await run(
    'UPDATE applications SET organizer_terms = 1 WHERE id = ?',
    [application.id]
  );

  const guest = await get(
    'SELECT * FROM users WHERE id = ?',
    [application.guest_id]
  );

  await sendMail(
    guest.email,
    'Termeni acceptați de organizator',
    `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Organizatorul a acceptat termenii contractului pentru nunta ${application.title}.</p>`
  );

  await finalizeContractIfReady(application.id);

  redirectBack(req, res, '/dashboard');
});

app.post('/applications/:id/guest-terms', auth, nuntasOnly, async (req, res) => {
  const application = await get(`
    SELECT a.*, w.title, w.organizer_id
    FROM applications a
    JOIN weddings w ON w.id = a.wedding_id
    WHERE a.id = ? AND a.guest_id = ?
  `, [req.params.id, req.session.userId]);

  if (!application || application.status !== 'contract_generat') {
    return redirectBack(req, res, '/history');
  }

  if (!req.body.guest_terms) {
    return redirectBack(req, res, '/history');
  }

  await run(
    'UPDATE applications SET guest_terms = 1 WHERE id = ?',
    [application.id]
  );

  const organizer = await get(
    'SELECT * FROM users WHERE id = ?',
    [application.organizer_id]
  );

  const guest = await get(
    'SELECT * FROM users WHERE id = ?',
    [req.session.userId]
  );

  await sendMail(
    organizer.email,
    'Termeni acceptați de nuntaș',
    `<p>${guest.first_name} ${guest.last_name} a acceptat termenii contractului pentru nunta ${application.title}.</p>`
  );

  await finalizeContractIfReady(application.id);

  redirectBack(req, res, '/history');
});

app.post('/applications/:id/:action', auth, organizerOnly, async (req, res) => {
  const application = await get(`
    SELECT a.*, w.title, w.organizer_id, w.free_seats, w.id AS wedding_id
    FROM applications a
    JOIN weddings w ON w.id = a.wedding_id
    WHERE a.id = ?
  `, [req.params.id]);

  if (!application || application.organizer_id !== req.session.userId) {
    return redirectBack(req, res, '/dashboard');
  }

  const guest = await get('SELECT * FROM users WHERE id = ?', [application.guest_id]);

  if (req.params.action === 'accept') {
    if (application.free_seats < 1) {
      await run(
        'UPDATE applications SET status = ? WHERE id = ?',
        ['respinsa', application.id]
      );

      await sendMail(
        guest.email,
        'Cerere imposibil de acceptat',
        `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Cererea ta pentru ${application.title} nu poate fi acceptată deoarece nu mai sunt locuri disponibile.</p>`
      );

      return res.render('message', {
        title: 'Nu mai sunt locuri',
        message: 'Cererea a fost oprită deoarece nu mai sunt locuri disponibile.'
      });
    }

    await generateContract(application.wedding_id, application.guest_id);

    await sendMail(
      guest.email,
      'Cerere acceptată',
      `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Organizatorul a acceptat cererea ta pentru ${application.title}. Contractul a fost generat. Intră în Istoric participări și acceptă termenii.</p>`
    );

    await sendMail(
      res.locals.user.email,
      'Contract generat',
      `<p>Bună, ${res.locals.user.first_name} ${res.locals.user.last_name}!</p><p>Ai acceptat cererea pentru ${application.title}. Contractul a fost generat. Intră în Dashboard și acceptă termenii.</p>`
    );
  }

  if (req.params.action === 'reject') {
    await run(
      'UPDATE applications SET status = ? WHERE id = ?',
      ['respinsa', application.id]
    );

    await sendMail(
      guest.email,
      'Cerere respinsă',
      `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Organizatorul a respins cererea ta pentru ${application.title}.</p>`
    );
  }

  res.redirect('/dashboard');
});
app.get('/guests', auth, organizerOnly, async (req, res) => {
  const guests = await all(`
    SELECT *
    FROM users
    WHERE available = 1
      AND role = 'nuntas'
      AND id <> ?
  `, [req.session.userId]);

  const weddings = await all(`
    SELECT w.*, u.first_name, u.last_name
    FROM weddings w
    JOIN users u ON u.id = w.organizer_id
    ORDER BY w.event_date
  `);

  const invited = req.query.invited === '1';
  res.render('guests', {
    guests,
    weddings,
    message: invited ? 'Invitația a fost trimisă cu succes!' : null
  });
});

app.post('/guests/invite', auth, organizerOnly, async (req, res) => {
  const guest = await get('SELECT * FROM users WHERE id = ?', [req.body.guest_id]);

  const wedding = await get(
    'SELECT * FROM weddings WHERE id = ?',
    [req.body.wedding_id]
  );

  if (!guest || !wedding) {
    return redirectBack(req, res, '/guests');
  }

  const exists = await get(
    'SELECT id FROM direct_invites WHERE wedding_id = ? AND guest_id = ?',
    [wedding.id, guest.id]
  );

  if (!exists) {
    await run(
      'INSERT INTO direct_invites(wedding_id, guest_id, status) VALUES(?, ?, ?)',
      [wedding.id, guest.id, 'trimisa']
    );
  }

  await sendMail(
    guest.email,
    'Invitație directă la nuntă',
    `
    <p>Bună, ${guest.first_name} ${guest.last_name}!</p>
    <p>Ai fost invitat la nunta: ${wedding.title}.</p>
    <p>Mesaj standard: Organizatorul dorește să participi la eveniment.</p>
    <p>Link eveniment: http://localhost:${PORT}/weddings/${wedding.id}</p>
    `
  );

  res.redirect('/guests?invited=1');
});

app.post('/invites/:id/accept', auth, nuntasOnly, async (req, res) => {
  const invite = await get(`
    SELECT di.*, w.title, w.organizer_id, w.free_seats
    FROM direct_invites di
    JOIN weddings w ON w.id = di.wedding_id
    WHERE di.id = ? AND di.guest_id = ?
  `, [req.params.id, req.session.userId]);

  if (!invite || invite.status !== 'trimisa') {
    return redirectBack(req, res, '/history');
  }

  if (invite.free_seats < 1) {
    await run(
      'UPDATE direct_invites SET status = ? WHERE id = ?',
      ['respinsa', invite.id]
    );

    return res.render('message', {
      title: 'Nu mai sunt locuri',
      message: 'Nu mai sunt locuri disponibile la această nuntă. Invitația a fost anulată.'
    });
  }

  await run(
    'UPDATE direct_invites SET status = ? WHERE id = ?',
    ['acceptata', invite.id]
  );

  await generateContract(invite.wedding_id, req.session.userId);

  const organizer = await get('SELECT * FROM users WHERE id = ?', [invite.organizer_id]);
  const guest = await get('SELECT * FROM users WHERE id = ?', [req.session.userId]);

  await sendMail(
    organizer.email,
    'Invitație acceptată - contract generat',
    `<p>${guest.first_name} ${guest.last_name} a acceptat invitația la nunta ${invite.title}. Contractul a fost generat. Intră în Dashboard și acceptă termenii.</p>`
  );

  await sendMail(
    guest.email,
    'Contract generat',
    `<p>Bună, ${guest.first_name} ${guest.last_name}!</p><p>Ai acceptat invitația la nunta ${invite.title}. Contractul a fost generat. Intră în Istoric participări și acceptă termenii.</p>`
  );

  redirectBack(req, res, '/history');
});

app.post('/invites/:id/reject', auth, nuntasOnly, async (req, res) => {
  const invite = await get(`
    SELECT di.*, w.title, w.organizer_id
    FROM direct_invites di
    JOIN weddings w ON w.id = di.wedding_id
    WHERE di.id = ? AND di.guest_id = ?
  `, [req.params.id, req.session.userId]);

  if (!invite || invite.status !== 'trimisa') {
    return redirectBack(req, res, '/history');
  }

  await run(
    'UPDATE direct_invites SET status = ? WHERE id = ?',
    ['respinsa', invite.id]
  );

  const organizer = await get('SELECT * FROM users WHERE id = ?', [invite.organizer_id]);
  const guest = await get('SELECT * FROM users WHERE id = ?', [req.session.userId]);

  await sendMail(
    organizer.email,
    'Invitație respinsă',
    `<p>${guest.first_name} ${guest.last_name} a respins invitația la nunta ${invite.title}.</p>`
  );

  redirectBack(req, res, '/history');
});

app.get('/history', auth, nuntasOnly, async (req, res) => {
  const apps = await all(`
    SELECT a.*, w.title, w.event_date, w.location, w.estimated_gift, w.organizer_id,
           u.first_name, u.last_name
    FROM applications a
    JOIN weddings w ON w.id = a.wedding_id
    JOIN users u ON u.id = w.organizer_id
    WHERE a.guest_id = ?
    ORDER BY a.created_at DESC
  `, [req.session.userId]);

  const invites = await all(`
    SELECT di.*, w.title, w.event_date, w.location, w.organizer_id,
           u.first_name, u.last_name
    FROM direct_invites di
    JOIN weddings w ON w.id = di.wedding_id
    JOIN users u ON u.id = w.organizer_id
    WHERE di.guest_id = ?
    ORDER BY di.created_at DESC
  `, [req.session.userId]);

  res.render('history', { apps, invites });
});

app.get('/profile/:id', async (req, res) => {
  const profile = await get(`
    SELECT id, first_name, last_name, email, description, profile_image, role
    FROM users
    WHERE id = ?
  `, [req.params.id]);

  const reviews = await all(`
    SELECT r.*, u.first_name, u.last_name, w.title
    FROM reviews r
    JOIN users u ON u.id = r.reviewer_id
    JOIN weddings w ON w.id = r.wedding_id
    WHERE r.reviewed_id = ?
    ORDER BY r.created_at DESC
  `, [req.params.id]);

  res.render('profile', { profile, reviews });
});

app.get('/reviews/new/:weddingId/:reviewedId', auth, (req, res) => {
  res.render('review', {
    weddingId: req.params.weddingId,
    reviewedId: req.params.reviewedId,
    error: null
  });
});

app.post('/reviews', auth, async (req, res) => {
  const stars = Number(req.body.stars);
  const weddingId = req.body.wedding_id;
  const reviewedId = req.body.reviewed_id;

  if (stars < 1 || stars > 5) {
    return res.render('review', {
      weddingId,
      reviewedId,
      error: 'Nota trebuie să fie între 1 și 5.'
    });
  }

  // Verifică dacă recenzia a fost deja lăsată
  const alreadyReviewed = await get(
    'SELECT id FROM reviews WHERE wedding_id = ? AND reviewer_id = ? AND reviewed_id = ?',
    [weddingId, req.session.userId, reviewedId]
  );

  if (alreadyReviewed) {
    return res.render('message', {
      title: 'Recenzie existentă',
      message: 'Ai lăsat deja o recenzie pentru această persoană la această nuntă.'
    });
  }

  await run(`
    INSERT INTO reviews (
      wedding_id,
      reviewer_id,
      reviewed_id,
      stars,
      comment
    )
    VALUES (?, ?, ?, ?, ?)
  `, [
    weddingId,
    req.session.userId,
    reviewedId,
    stars,
    req.body.comment
  ]);

  res.redirect('/profile/' + reviewedId);
});


// Middleware de eroare global - prinde erorile din rute async
app.use((err, req, res, next) => {
  console.error('Eroare server:', err);
  res.status(500).render('message', {
    title: 'Eroare server',
    message: 'A apărut o eroare internă: ' + err.message
  });
});

initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`Casa-de-Piatra rulează la http://localhost:${PORT}`);
  });
});