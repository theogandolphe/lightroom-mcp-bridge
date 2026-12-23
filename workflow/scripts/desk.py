"""Local desktop light table. Keep culling notes independent of signed Lightroom runs."""
import hashlib, io, json, os, re, subprocess, sys, tempfile
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, simpledialog, ttk
from PIL import Image, ImageTk
from contact import preview
from detail import sample, hints, repeated

BASE = Path(__file__).resolve().parents[1]
LOCAL = BASE / '.local'
BG, PANEL, FG, DIM, GOLD = '#101213', '#1d2023', '#f6f3ea', '#aeb8bc', '#efbd7c'
MARKS = ('Unmarked', 'Keep', 'Check focus', 'Check shadows', 'Check framing', 'Hold')

def read(p):
    return json.loads(p.read_bytes())

def checked(path, expected):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError('Changed file • ' + path.name)
    return data

class Shoot:
    def __init__(self, folder):
        self.folder = Path(folder).resolve()
        self.cut = read(self.folder/'cut.json')
        self.album = json.loads(checked(self.folder/'sources.json', self.cut['sources']))
        self.run = self.album['slug'] + '-' + self.cut['revision']
        if not re.fullmatch('[a-z0-9-]{1,53}', self.run):
            raise ValueError('Invalid project name')
        self.rows = {r['key']: r for r in self.album['rows']}
        self.frames = {f['key']: f for f in self.cut['frames']}
        if not self.rows or self.rows.keys()!=self.frames.keys():
            raise ValueError('Check source coverage')
        for k, f in self.frames.items():
            if f['label'] != self.rows[k]['label'] or not re.fullmatch('[a-zA-Z0-9_-]{1,48}', f['label']):
                raise ValueError('Check frame identity')
        self.edition = self.folder/'editions'/self.run
        self.proofs = self.folder/'state'/'runs'/self.run
        selected = [f for f in self.frames.values() if f['decision']=='select']
        self.pending = sum(f['decision']=='pending' for f in self.frames.values())
        self.ready = not self.pending and 0<len(selected)<=500 and all(
            f.get('intent','').strip() and (f.get('edit') or {}).get('set') for f in selected)
        self.proved = self.ready and all((self.proofs/(f['label']+'-verified.json')).exists() for f in selected)
        ledger = self.folder/'state'/'release'/self.run
        if (ledger/'cut.started').exists() and read(ledger/'cut.started')['input']['cut'] != self.cut:
            raise ValueError('Cut changed after development. Use a new revision.')
        delivery = ledger/'delivery.json'
        self.exports = {r['key']: r for r in read(delivery)['result']} if delivery.exists() else {}
        review = self.edition/'review'/'review.json'
        self.reviews = {r['copy']:r for r in read(review)} if review.exists() else {}
        self.notes = self.folder/('marks-'+self.run+'.json')
        self.saved = self.notes.read_bytes() if self.notes.exists() else None
        self.marks = json.loads(self.saved) if self.saved is not None else {}
        if not self.marks.keys() <= self.rows.keys():
            raise ValueError('Unknown frame in notes')

    def mark(self, key, value):
        if key not in self.rows or value not in MARKS:
            raise ValueError('Invalid mark')
        if (self.notes.read_bytes() if self.notes.exists() else None) != self.saved:
            raise ValueError('Marks changed in another window. Reload first.')
        marks = dict(self.marks)
        if value == MARKS[0]:
            marks.pop(key, None)
        else:
            marks[key] = value
        data = json.dumps(marks, indent=2).encode()
        with tempfile.NamedTemporaryFile(dir=self.folder, delete=False) as out:
            out.write(data)
        os.replace(out.name, self.notes)
        self.marks, self.saved = marks, data

    def assign(self, key, coverage=None):
        if key not in self.rows:raise ValueError('Unknown source')
        if coverage is None:
            item=self.exports[key]
            review=self.reviews[item['copy']]
            path=self.edition/'review'/'heroes.json'
            if (self.edition/'Delivery').exists():raise ValueError('Already delivered')
            if review['grade']!='Strong' or review['sha256']!=item['hash'] or self.marks.get(key)=='Hold':
                raise ValueError('Only a reviewed Strong export can be a Hero.')
            checked(Path(item['path']),item['hash'])
        else:
            coverage=coverage.strip()
            if not coverage:raise ValueError('Name the person or moment')
            path=self.folder/'coverage.json'
        data=read(path) if path.exists() else {}
        if coverage is None:
            active=key not in data
            if active:data[key]=item['hash']
            else:del data[key]
        else:
            keys=data.setdefault(coverage,[])
            active=key not in keys
            if active:keys.append(key)
            else:keys.remove(key)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as out:
            out.write(json.dumps(data,indent=2).encode())
        os.replace(out.name,path)
        return active

    def grade_export(self,key,points,grade,limits,reason):
        from graded_album import checks
        item=self.exports[key]
        path=self.edition/'review'/'review.json'
        if any((self.edition/name).exists() for name in ('Delivery','Album.html')):
            raise ValueError('Edition already released')
        if read(self.folder/'cut.json')!=self.cut:
            raise ValueError('Cut changed. Reload.')
        records=read(path)
        if len(records)!=len(self.reviews) or {r['copy']:r for r in records}!=self.reviews:
            raise ValueError('Reviews changed. Reload.')
        previous=self.reviews[item['copy']]
        if previous['grade'] is not None:
            raise ValueError('Already reviewed')
        checked(Path(item['path']),item['hash'])
        record=dict(previous,regions=[list(p) for p in points],grade=grade,limits=limits,reason=reason.strip())
        checks([{'Lightroom ID':item['copy'],'Original stem':self.rows[key]['label'],'SHA256':item['hash']}],[record])
        records[records.index(previous)]=record
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as out:
            out.write(json.dumps(records,indent=2).encode())
        os.replace(out.name,path)
        self.reviews[item['copy']]=record

    def picture(self, key, camera=False):
        row = self.rows[key]
        label = row['label']
        verified = self.proofs/(label+'-verified.json')
        if not camera and key in self.exports:
            item = self.exports[key]
            if item['source'] != label:
                raise ValueError('Export identity mismatch')
            review = self.reviews.get(item['copy'], {})
            if review and (review['sha256'] != item['hash'] or review['source'] != label):
                raise ValueError('Review mismatch')
            data = checked(Path(item['path']), item['hash'])
            return Image.open(io.BytesIO(data)), 'Export', review
        if not camera and verified.exists():
            data = checked(self.proofs/(label+'.jpg'), read(verified)['sha256'])
            return Image.open(io.BytesIO(data)), 'Proof', {}
        root = Path(self.album['root']).resolve()
        source = (root/row['path']).resolve()
        if not source.is_relative_to(root) or source.suffix.lower() != '.arw':
            raise ValueError('Check original path')
        current = row.copy()
        im = preview(root, current)
        if current['preview_sha256'] != row['preview_sha256']:
            raise ValueError('Camera preview changed')
        return im, 'Embedded preview', {}

def detail_box(size, view, point):
    box = []
    for total, window, fraction in zip(size, view, point):
        length = min(total, window)
        start = max(0, min(total-length, round(fraction*total-length/2)))
        box.append((start, start+length))
    return box[0][0], box[1][0], box[0][1], box[1][1]

class Desk:
    def __init__(self, root):
        self.root = root
        root.title('Fieldroom   /   Photo desk')
        root.configure(bg=BG)
        root.geometry('1320x850')
        root.minsize(1100,700)
        root.option_add('*Font', '{Segoe UI} 10')
        self.project = self.key = self.image = self.job = self.point = None
        self.camera = False
        self.pin = None
        bar = tk.Frame(root, bg=PANEL, pady=10, padx=12)
        bar.pack(fill='x')
        def button(parent, title, action, accent=False):
            b = tk.Button(parent,text=title,command=action,bg=GOLD if accent else '#303539',
                          fg=BG if accent else FG,relief='flat',padx=6,pady=4,cursor='hand2')
            b.pack(side='left',padx=3)
            return b
        tk.Label(bar,text='FIELDROOM',bg=PANEL,fg=GOLD,font=('Segoe UI',13,'bold')).pack(side='left',padx=(5,20))
        button(bar,'New shoot',self.new)
        button(bar,'Open',self.choose)
        button(bar,'Reload',lambda:self.load(self.project.folder) if self.project else None)
        self.actions={}
        for name,mode in [('Check catalog','check'),('Develop copies','develop'),('Export JPEGs','export'),('Open PSD','photoshop')]:
            self.actions[mode]=button(bar,name,lambda m=mode:self.stage(m))
        self.gallery=button(bar,'Gallery',lambda:os.startfile(self.project.edition/'Album.html'),True)
        self.report=button(bar,'Detail report',lambda:os.startfile(self.project.edition/'Detail.html'))
        self.workflow=button(bar,'Run album',self.run_album,True)
        self.status=tk.Label(root,text='Open a project or scan a new shoot',bg=PANEL,fg=FG,anchor='w',padx=16,pady=9)
        self.status.pack(side='bottom',fill='x')
        side=tk.Frame(root,bg=PANEL,width=245)
        side.pack(side='left',fill='y')
        side.pack_propagate(False)
        def caption(parent, color=FG, size=10):
            w=tk.Label(parent,fg=color,bg=parent['bg'],anchor='w',justify='left',font=('Segoe UI',size),wraplength=215)
            w.pack(fill='x',padx=14,pady=6)
            return w
        self.title=caption(side,GOLD,13)
        self.stats=caption(side,DIM)
        self.filter=ttk.Combobox(side,state='readonly',values=['All frames','Marked','Selects','Pending','Reserve','Same burst'])
        self.filter.current(0)
        self.filter.pack(fill='x',padx=12,pady=6)
        self.filter.bind('<<ComboboxSelected>>',lambda e:self.listing())
        self.search=tk.Entry(side,bg=BG,fg=FG,insertbackground=FG,relief='flat')
        self.search.pack(fill='x',padx=12,ipady=5)
        self.search.bind('<KeyRelease>',lambda e:self.listing())
        self.list=tk.Listbox(side,height=3,bg=PANEL,fg=FG,selectbackground='#43535b',selectforeground=FG,
                             font=('Consolas',10),highlightthickness=0,relief='flat',exportselection=False)
        self.list.pack(fill='both',expand=True,padx=10,pady=10)
        self.list.bind('<<ListboxSelect>>',lambda e:self.select())
        right=tk.Frame(root,bg=PANEL,width=248)
        right.pack(side='right',fill='y')
        right.pack_propagate(False)
        self.name=caption(right,FG,15)
        self.meta=caption(right,DIM)
        self.intent=caption(right)
        self.grade=caption(right,GOLD,12)
        self.reason=caption(right)
        self.diagnostic=caption(right,GOLD)
        caption(right,DIM).configure(text='REVIEW MARK   /   LOCAL')
        self.mark=ttk.Combobox(right,values=MARKS,state='readonly')
        self.mark.pack(fill='x',padx=14,pady=5)
        self.mark.bind('<<ComboboxSelected>>',self.flag)
        self.framing=tk.Button(right,text='Compare framing',command=self.compose,
                               bg='#303539',fg=FG,relief='flat',pady=5,cursor='hand2')
        self.framing.pack(fill='x',padx=14,pady=6)
        self.creative=tk.Button(right,text='Creative review',command=lambda:self.compose(True),
                                bg='#303539',fg=FG,relief='flat',pady=5,cursor='hand2')
        self.creative.pack(fill='x',padx=14)
        labels=tk.Frame(side,bg=PANEL)
        labels.pack(side='bottom',fill='x',padx=9,pady=4)
        self.cover=button(labels,'Coverage',self.assign_coverage)
        self.hero=button(labels,'Hero',self.assign_hero)
        self.visits={}
        self.review_button=button(side,'Review export',self.review_export)
        self.review_button.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.delivery=button(side,'Build album',self.deliver)
        self.delivery.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.background_check=button(side,'Inspect backgrounds',self.inspect_backgrounds)
        self.background_check.pack_forget()
        self.retoucher=button(side,'Test spot repair',self.test_spots)
        self.retoucher.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.noise_trial=button(side,'Test Denoise',self.test_noise)
        self.noise_trial.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.studies=button(side,'Test two edits',self.auto_studies)
        self.studies.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.looks=button(side,'Compare styles',self.style_study)
        self.looks.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.plan=button(side,'Editorial plan',self.editorial_plan)
        self.plan.pack_configure(side='bottom',fill='x',padx=12,pady=2)
        self.scout=button(side,'Shoot review',self.shoot_review)
        self.scout.pack_configure(side='bottom',fill='x',padx=12,pady=6)
        self.scout.bind('<Shift-Button-1>',self.refresh_shoot)
        caption(right,DIM).configure(text='Click the export to inspect pixels. Click again to fit.\n\nUse arrows to browse. Press B to compare with camera.')
        self.region=button(tk.Frame(root),'Next detail',self.detail)
        self.region.master.pack(side='bottom',pady=9)
        self.region.master.configure(bg=BG)
        self.subject=button(self.region.master,'Find subjects',self.find_subject)
        self.detector=None
        button(self.region.master,'Fit',lambda:self.zoom(None))
        button(self.region.master,'Camera / edit',self.toggle)
        self.compare=button(self.region.master,'Pin for comparison',self.pin_current)
        self.info=tk.Label(root,bg=BG,fg=DIM,pady=10)
        self.info.pack(fill='x')
        self.canvas=tk.Canvas(root,bg=BG,highlightthickness=0)
        self.canvas.pack(fill='both',expand=True)
        self.canvas.bind('<Configure>',lambda e:self.paint())
        self.canvas.bind('<Button-1>',self.click)
        for k,d in [('Left',-1),('Right',1)]:
            root.bind('<'+k+'>',lambda e,n=d:self.move(n) if e.widget not in (self.search,self.mark,self.filter) else None)
        root.bind('b',lambda e:self.toggle() if e.widget!=self.search else None)
        root.protocol('WM_DELETE_WINDOW',self.close)
        self.controls()

    def close(self):
        if self.job:
            self.status.config(text='Wait for the current operation to finish before closing.')
        else:
            self.root.destroy()

    def controls(self):
        p=self.project
        batch=p and p.pending and 'Keep' in p.marks.values()
        self.workflow.config(text='Develop Keeps' if batch else 'Run album',
                             state='normal' if p and not self.job else 'disabled')
        for m,b in self.actions.items():
            ok=p and not self.job and (
                m=='check' or m=='develop' and p.ready and not p.proved or
                m=='export' and p.proved and not p.exports or
                m=='photoshop' and self.key in p.exports and self.image and self.kind=='Export')
            b.config(state='normal' if ok else 'disabled')
        self.gallery.config(state='normal' if p and (p.edition/'Album.html').exists() else 'disabled')
        self.report.config(state='normal' if p and (p.edition/'Detail.html').exists() else 'disabled')
        self.mark.config(state='readonly' if self.key else 'disabled')
        self.region.config(state='normal' if self.key and self.regions else 'disabled')
        self.subject.config(state='normal' if self.image else 'disabled')
        self.framing.config(state='normal' if self.image else 'disabled')
        self.creative.config(state='normal' if self.image else 'disabled')
        delivered=p and (p.edition/'Delivery'/'Album.html').exists()
        if delivered and (p.edition/'Delivery'/'Manifest.json').is_file():
            self.background_check.pack(side='bottom',fill='x',padx=12,pady=2,after=self.delivery)
            self.background_check.config(state='disabled' if self.job else 'normal')
        else:self.background_check.pack_forget()
        prepare=p and p.exports and not (p.edition/'Index.csv').exists()
        record=p.reviews.get(p.exports[self.key]['copy']) if p and self.key in p.exports else None
        eligible=record and not record['grade'] and self.image and self.kind=='Export' and not delivered and not (p.edition/'Album.html').exists()
        self.cover.config(state='normal' if self.key and not self.job else 'disabled')
        self.hero.config(state='normal' if record and record['grade']=='Strong' and self.image and
                          self.kind=='Export' and not delivered and not self.job else 'disabled')
        self.review_button.config(text='Prepare reviews' if prepare else 'Review export',
            state='normal' if not self.job and (prepare or eligible) else 'disabled')
        ready=p and p.reviews and len(p.exports)==len(p.reviews) and all(r['grade'] for r in p.reviews.values())
        self.delivery.config(text='Open album' if delivered else 'Build album',
            state='normal' if p and not self.job and (delivered or ready) else 'disabled')
        count=sum(v=='Keep' for v in p.marks.values()) if p else 0
        edit=(p.frames[self.key].get('edit') or {}) if self.key else {}
        eligible_spot=self.key and self.image and self.kind in ('Proof','Export') and edit.get('cleanRetouch') and not edit.get('spots')
        self.retoucher.config(state='normal' if eligible_spot and not self.job else 'disabled')
        noise_ok=ready and record and record['grade']=='Album' and 'N' in record['limits'] and not edit.get('denoise')
        self.noise_trial.config(state='normal' if noise_ok and not self.job else 'disabled')
        styles_ok=ready and record and record['grade']!='Reserve' and 'F' not in record['limits']
        self.looks.config(state='normal' if styles_ok and not self.job else 'disabled')
        self.studies.config(state='normal' if p and not self.job and (count or self.key) else 'disabled',
                            text=f'Test two edits · {count} marked' if count else 'Test two edits · current')
        self.plan.config(state='normal' if p and not self.job else 'disabled')
        self.scout.config(state='normal' if p and not self.job else 'disabled',
                          text='Open shoot review' if p and (p.folder/'scout'/'Review.html').exists() else 'Scan shoot')
        self.compare.config(state='normal' if self.image or self.pin else 'disabled')

    def assign_coverage(self):
        path=self.project.folder/'coverage.json'
        current=[name for name,keys in read(path).items() if self.key in keys] if path.exists() else []
        name=simpledialog.askstring('Coverage','Name a confirmed person or moment. Repeat the name to remove this frame.\nCurrent groups · '+', '.join(current),parent=self.root)
        if name:
            try:added=self.project.assign(self.key,name)
            except Exception as exc:return messagebox.showerror('Coverage',str(exc))
            self.status.config(text=('Added to ' if added else 'Removed from ')+name)

    def assign_hero(self):
        try:added=self.project.assign(self.key)
        except Exception as exc:return messagebox.showerror('Heroes',str(exc))
        self.status.config(text='Hero selected' if added else 'Removed from Heroes')

    def review_export(self):
        p=self.project
        if not (p.edition/'Index.csv').exists():
            return self.start([sys.executable,'scripts/project.py',str(p.folder),'prepare'],p.folder,'Prepare reviews')
        key=self.key
        points=self.visits.get((p.folder,p.run,p.exports[key]['hash']),[])
        if len(points)<3:
            return messagebox.showinfo('Native review','Click at least three distinct details in the export. Check the subject, an edge and a shadow or highlight.')
        grade=simpledialog.askstring('Review '+p.rows[key]['label'],'Grade this export as Strong, Album or Reserve.',parent=self.root)
        if not grade:return
        grade=grade.strip().title()
        if grade not in ('Strong','Album','Reserve'):return messagebox.showerror('Review','Unknown grade.')
        limits=''
        if grade!='Strong':
            limits=simpledialog.askstring('Limits','Enter any applicable letters. F focus, N noise, D detail, H highlights, A artifacts.',parent=self.root)
            if limits is None:return
            limits=limits.strip().upper()
        reason=simpledialog.askstring('Review','What did the full-size checks show?',parent=self.root)
        if not reason:return
        try:p.grade_export(key,points,grade,limits,reason)
        except Exception as exc:return messagebox.showerror('Review',str(exc))
        self.select()

    def run_album(self):
        p=self.project
        if read(p.folder/'cut.json')!=p.cut or (p.notes.read_bytes() if p.notes.exists() else None)!=p.saved:
            return messagebox.showerror('Project changed','Reload before continuing.')
        args=[sys.executable,'scripts/workflow.py',str(p.folder)]
        if p.pending and 'Keep' in p.marks.values():args.append('--keeps')
        self.start(args,p.folder,'Album workflow',p.folder/'Workflow.html')

    def inspect_backgrounds(self):
        p=self.project
        out=p.edition/'Backgrounds'
        self.start([sys.executable,'scripts/distractions.py',str(p.edition/'Delivery'),str(out)],
                   p.folder,'Background inspection',out/'Inspection.html')

    def deliver(self):
        p=self.project
        page=p.edition/'Delivery'/'Album.html'
        if page.exists():return os.startfile(page)
        if read(p.folder/'cut.json')!=p.cut:
            return messagebox.showerror('Project changed','Reload before publishing.')
        self.run_album()

    def test_noise(self):
        import uuid
        p=self.project
        if read(p.folder/'cut.json')!=p.cut:
            return messagebox.showerror('Project changed','Reload before creating studies.')
        slug=p.album['slug'][:16]+'-nr-'+uuid.uuid4().hex[:7]
        dest=p.folder/'studies'/slug
        self.start([sys.executable,'scripts/detail_study.py',str(p.folder),p.frames[self.key]['label'],
                    str(dest),slug,'--render'],p.folder,'Denoise trial',dest/'Details.html')

    def test_spots(self):
        import uuid
        p=self.project
        if read(p.folder/'cut.json')!=p.cut:
            return messagebox.showerror('Project changed','Reload before creating studies.')
        origin=p.folder.parent if p.folder.name=='alternative' else p.folder
        if (origin/'study.json').exists():
            context=Path(read(origin/'study.json')['source'])
        else:
            chosen=filedialog.askdirectory(title='Choose the scanned shoot with camera previews')
            if not chosen:return
            context=Path(chosen)
        slug=p.album['slug'][:16]+'-heal-'+uuid.uuid4().hex[:7]
        dest=p.folder/'studies'/slug
        self.start([sys.executable,'scripts/refinement.py',str(p.folder),str(context),p.frames[self.key]['label'],
                    str(dest),slug,'--develop'],p.folder,'Repair trial',dest/'Repairs.html')

    def style_study(self):
        import uuid
        p=self.project
        if read(p.folder/'cut.json')!=p.cut:
            return messagebox.showerror('Project changed','Reload before creating studies.')
        slug=p.album['slug'][:9]+'-look-'+uuid.uuid4().hex[:7]
        dest=p.folder/'studies'/slug
        self.start([sys.executable,'scripts/trials.py','run',str(dest),'--creative','--source',str(p.folder),
                    '--slug',slug,'--labels',p.frames[self.key]['label']],p.folder,'Creative trials',dest/'Compare.html')

    def auto_studies(self):
        import uuid
        p=self.project
        if read(p.folder/'cut.json')!=p.cut or (p.notes.read_bytes() if p.notes.exists() else None)!=p.saved:
            return messagebox.showerror('Project changed','Reload before creating studies.')
        labels=[f['label'] for k,f in p.frames.items() if p.marks.get(k)=='Keep']
        if not labels:labels=[p.frames[self.key]['label']]
        slug=p.album['slug'][:17]+'-test-'+uuid.uuid4().hex[:7]
        dest=p.folder/'studies'/slug
        self.start([sys.executable,'scripts/auto_edit.py','run',str(p.folder),str(dest),slug,*labels],
                   p.folder,'Lightroom studies',dest/'Compare.html')

    def editorial_plan(self):
        folder=self.project.folder
        script='editorial.py' if (folder/'scout'/'Plan.html').exists() else 'scout.py'
        self.start([sys.executable,str(BASE/'scripts'/script),str(folder)],folder,'Editorial plan',folder/'scout'/'Plan.html')

    def refresh_shoot(self,event=None):
        if self.project and not self.job:
            folder=self.project.folder
            self.start([sys.executable,str(BASE/'scripts/scout.py'),str(folder)],folder,'Shoot review')
        return 'break'

    def shoot_review(self):
        folder=self.project.folder
        page=folder/'scout'/'Review.html'
        if page.exists():
            import webbrowser
            label=self.project.rows[self.key]['label'] if self.key else ''
            webbrowser.open(page.as_uri()+'#'+label)
        else:
            self.refresh_shoot()

    def choose(self):
        if self.job:return
        folder=filedialog.askdirectory(initialdir=LOCAL,title='Choose the folder containing sources.json')
        if folder:self.load(folder)

    def load(self,folder):
        if self.job:return
        try:p=Shoot(folder)
        except Exception as exc:return messagebox.showerror('Project',str(exc))
        if not self.project or p.folder!=self.project.folder:
            self.key=None
            self.camera=False
        self.project=p
        self.pin=None
        self.compare.config(text='Pin for comparison')
        self.title.config(text=p.run)
        stage = (f'{p.pending} awaiting decisions' if p.pending else
                 'Exported' if p.exports else 'Inspect proofs before export' if p.proved else
                 'Ready to develop' if p.ready else 'Needs creative settings')
        self.status.config(text=stage+'    /    '+str(p.folder))
        self.filter.current(0)
        self.search.delete(0,'end')
        self.listing()

    def listing(self):
        p=self.project
        if not p:return
        mode=self.filter.get()
        if mode=='Same burst' and self.key:self.burst=p.rows[self.key]['sequence']
        self.keys=[]
        self.list.delete(0,'end')
        for k,f in p.frames.items():
            row=p.rows[k]
            if self.search.get().lower() not in row['path'].lower():continue
            if mode=='Marked' and k not in p.marks:continue
            if mode=='Same burst' and row['sequence']!=getattr(self,'burst',None):continue
            if mode in ('Pending','Reserve','Selects') and f['decision']!=mode.lower().rstrip('s'):continue
            self.keys.append(k)
            self.list.insert('end',f"{row['index']:03}  {f['label']}  "+p.marks.get(k,''))
        self.stats.config(text=f'{len(self.keys)} / {len(p.frames)} frames    ·    {len(p.marks)} marked\nFilter by filename or folder')
        self.go(self.keys.index(self.key) if self.key in self.keys else 0)

    def move(self,n):
        if self.key:self.go(self.keys.index(self.key)+n)

    def go(self,i):
        if self.keys:
            i=max(0,min(i,len(self.keys)-1))
            self.list.selection_clear(0,'end')
            self.list.selection_set(i)
            self.list.activate(i)
            self.list.see(i)
        self.select()

    def select(self):
        self.image=self.point=self.key=None
        self.targets=None
        self.subject.config(text='Find subjects')
        self.regions=[]
        self.idx=-1
        self.canvas.delete('all')
        for w in (self.name,self.intent,self.grade,self.reason,self.meta,self.info,self.diagnostic):w.config(text='')
        self.mark.set('')
        if not self.list.curselection():return self.controls()
        self.key=k=self.keys[self.list.curselection()[0]]
        p=self.project
        row,f=p.rows[k],p.frames[k]
        self.name.config(text=f['label'])
        self.meta.config(text=f"{row['time']}\nSession {row['session']}    /    Sequence {row['sequence']}\n{f['decision'].upper()}    "+' · '.join(f['tags']))
        self.mark.set(p.marks.get(k,MARKS[0]))
        self.intent.config(text=f['intent'])
        try:
            self.image,self.kind,r=p.picture(k,self.camera)
            self.regions=r.get('regions',[])
            self.summary=''
            if self.kind=='Export':
                flags=repeated([sample(self.image,pt) for pt in self.regions])
                self.summary='Repeated signals · '+' / '.join(flags) if flags else 'Click to inspect local detail'
                self.diagnostic.config(text=self.summary)
            self.grade.config(text=r.get('grade') or 'Unreviewed view')
            self.reason.config(text=r.get('reason',''))
            self.paint()
        except Exception as exc:
            self.image=None
            self.info.config(text=str(exc)[:100])
        self.controls()

    def flag(self,event):
        try:self.project.mark(self.key,self.mark.get())
        except Exception as exc:messagebox.showerror('Mark',str(exc))
        self.listing()

    def toggle(self):
        self.camera=not self.camera
        self.select()

    def pin_current(self):
        if self.pin:
            self.pin=None
        else:
            self.pin=(self.key,self.kind,self.image)
        self.compare.config(text='Unpin' if self.pin else 'Pin for comparison')
        self.zoom(None)

    def zoom(self,point):
        self.point=point
        if self.image and self.kind=='Export':
            message=self.summary
            if point:
                visits=self.visits.setdefault((self.project.folder,self.project.run,self.project.exports[self.key]['hash']),[])
                if not any(abs(x-point[0])*self.image.width<112 and abs(y-point[1])*self.image.height<80 for x,y in visits):
                    visits.append(tuple(map(float,point)))
                self.status.config(text=f'{len(visits)} distinct native samples on this export')
                result=sample(self.image,point)
                flags=hints(result)
                message='Inspect · '+(' / '.join(flags) or 'Judge visually')
                if result['grain'] is None:message+='\nToo little shade to measure grain'
            self.diagnostic.config(text=message)
        self.paint()

    def detail(self):
        if self.regions:
            self.idx=(self.idx+1)%len(self.regions)
            self.zoom(self.regions[self.idx])

    def framing_page(self,creative=False):
        import base64
        from subjects import Detector
        if self.detector is None:self.detector=Detector()
        p=self.project
        row=p.rows[self.key]
        if creative:
            from creative import measure,render
            frame=measure(self.image,self.detector.detect(self.image))
            frame['label']=self.kind
        else:
            from composition import analyze,direction
            from composition_report import render
            frame=analyze(self.image,self.detector)
            frame['title']=self.kind
        if self.kind=='Embedded preview':
            root=Path(p.album['root']).resolve()
            source=(root/row['path']).resolve()
            if not source.is_relative_to(root):raise ValueError('Outside shoot')
            with source.open('rb') as stream:
                stream.seek(row['offset'])
                raw=stream.read(row['length'])
            if hashlib.sha256(raw).hexdigest()!=row['preview_sha256']:raise ValueError('Changed preview')
            frame['url']='data:image/jpeg;base64,'+base64.b64encode(raw).decode()
        else:
            frame['path']=p.exports[self.key]['path'] if self.kind=='Export' else p.proofs/(row['label']+'.jpg')
        drift=None
        if not creative and any(b['label']=='Board' for b in frame['boxes']):
            drift=direction(p.album,self.key,self.detector)
        folder=LOCAL/('creative' if creative else 'framing')
        folder.mkdir(parents=True,exist_ok=True)
        dest=Path(tempfile.mkdtemp(dir=folder))/'Frame.html'
        review=p.reviews.get(p.exports[self.key]['copy'],{}) if self.kind=='Export' else {}
        render([dict(name=row['label'],frames=[frame],motion=drift,
                     grade=review.get('grade'),reason=review.get('reason'))],dest)
        return dest

    def compose(self,creative=False):
        self.root.config(cursor='watch')
        self.root.update_idletasks()
        try:os.startfile(self.framing_page(creative))
        except Exception as exc:messagebox.showerror('Creative review' if creative else 'Framing',str(exc))
        finally:self.root.config(cursor='')

    def find_subject(self):
        if self.targets is None:
            self.root.config(cursor='watch')
            self.root.update_idletasks()
            try:
                from subjects import Detector
                if self.detector is None:self.detector=Detector()
                self.targets=self.detector.locate(self.image)
                self.target_index=0
            except Exception as exc:
                return messagebox.showerror('Subject detection',str(exc))
            finally:
                self.root.config(cursor='')
        if not self.targets:
            self.zoom(None)
            self.diagnostic.config(text='No reliable target. Inspect manually.')
            return
        i=self.target_index
        label,x,y,_=self.targets[i]
        if self.kind=='Export':
            self.zoom((x,y))
            self.diagnostic.config(text=label+'\n'+self.diagnostic['text'])
        else:
            self.diagnostic.config(text=label+'\nPreview only. Check focus on export.')
        self.subject.config(text=f'Next subject  {i+1}/{len(self.targets)}')
        self.target_index=(i+1)%len(self.targets)
        if self.kind!='Export':self.paint()

    def click(self,event):
        if self.point:return self.zoom(None)
        if not self.image or self.kind!='Export':return
        x,y=(event.x-self.x)/self.photo.width(),(event.y-self.y)/self.photo.height()
        if 0<x<1 and 0<y<1:self.zoom((x,y))

    def paint(self):
        if not self.image:return
        im=self.image
        w,h=self.canvas.winfo_width(),self.canvas.winfo_height()
        if min(w,h)<10:return
        self.canvas.delete('all')
        offset=0
        left=''
        if self.pin and not self.point:
            key,kind,ref=self.pin
            offset=w//2+5
            w-=offset
            left=self.project.rows[key]['label']+' · '+kind+'     |     '+self.name['text']+' · '
            ratio=min(1,w/ref.width,h/ref.height)
            self.reference=ImageTk.PhotoImage(ref.resize((max(1,round(ref.width*ratio)),max(1,round(ref.height*ratio))),Image.Resampling.LANCZOS))
            self.canvas.create_image(w//2,h//2,image=self.reference)
        if self.point:
            pic=im.crop(detail_box(im.size,(w,h),self.point))
        else:
            ratio=min(1,w/im.width,h/im.height)
            pic=im.resize((max(1,round(im.width*ratio)),max(1,round(im.height*ratio))),Image.Resampling.LANCZOS)
        self.photo=ImageTk.PhotoImage(pic)
        self.x,self.y=offset+(w-pic.width)//2,(h-pic.height)//2
        self.canvas.create_image(self.x,self.y,image=self.photo,anchor='nw')
        if self.targets and not self.point:
            for i,(_,x,y,_) in enumerate(self.targets):
                cx,cy=self.x+x*pic.width,self.y+y*pic.height
                active=i==(self.target_index-1)%len(self.targets)
                self.canvas.create_oval(cx-9,cy-9,cx+9,cy+9,outline=GOLD if active else 'white',
                                        width=3 if active else 1,tags='subject')
        if self.point:
            x,y,_,_=detail_box(im.size,(224,160),self.point)
            u,v,_,_=detail_box(im.size,(w,h),self.point)
            x+=self.x-u
            y+=self.y-v
            self.canvas.create_rectangle(x-1,y-1,x+224,y+160,outline=GOLD,dash=(4,5))
        view='100%' if self.point else 'Fit'
        self.info.config(text=f'{left}{self.kind}    /    {im.width} × {im.height}    /    {view}')

    def new(self):
        if self.job:return
        source=filedialog.askdirectory(title='Choose Sony shoot')
        if not source:return
        catalog=filedialog.askopenfilename(title='Choose Lightroom catalog',filetypes=[('Lightroom','*.lrcat')])
        if not catalog:return
        slug=simpledialog.askstring('New shoot','Project name in lowercase letters, numbers and hyphens')
        if not slug:return
        if not re.fullmatch('[a-z0-9-]{1,32}',slug):return messagebox.showerror('Project name','Use 1–32 lowercase letters, digits or hyphens.')
        folder=LOCAL/slug
        self.start([sys.executable,'scripts/workflow.py',str(folder),'--from-raw',source,'--catalog',catalog],folder,'Scanning camera files',folder/'Workflow.html')

    def stage(self,mode):
        p=self.project
        if read(p.folder/'cut.json')!=p.cut:
            return messagebox.showerror('Project changed','Reload before running a stage.')
        args=['node','studio.mjs','project',str(p.folder),mode]
        if mode=='photoshop':args.append(p.frames[self.key]['label'])
        self.start(args,p.folder,mode.title())

    def start(self,args,folder,label,page=None):
        if self.job:return
        self.log=tempfile.TemporaryFile()
        try:
            self.job=subprocess.Popen(args,cwd=BASE,stdout=self.log,stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0),env=dict(os.environ,PYTHONUTF8='1'))
        except OSError as exc:
            self.log.close()
            return messagebox.showerror('Launch',str(exc))
        self.controls()
        self.status.config(text=label+'…')
        def poll():
            if self.job.poll() is None:return self.root.after(250,poll)
            code=self.job.returncode
            self.job=None
            self.log.seek(0)
            msg=self.log.read().decode('utf8','replace').strip()
            self.log.close()
            if not code:
                if '--keeps' in args:
                    from workflow import batch_path
                    batch=batch_path(self.project)
                    if (batch/'Workflow.html').is_file():
                        folder=batch
                        page=batch/'Workflow.html'
                self.load(folder)
                if page:os.startfile(page)
            self.controls()
            self.status.config(text=label+(' failed' if code else ' complete   •   '+msg[-145:].replace('\n',' ')))
            if code:messagebox.showerror(label,msg[-1500:])
        poll()

if __name__=='__main__':
    root=tk.Tk()
    app=Desk(root)
    if len(sys.argv)>1:app.load(sys.argv[1])
    root.mainloop()
